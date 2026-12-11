import type {
  AdmitRequest,
  AgentCliPort,
  AgentOwner,
  AgentRow,
  AgentUsage,
  AgtFailureReason,
  AttemptContext,
  CliFamily,
  GuardrailProfile,
  LaunchSpec,
} from '../agt.types'
import { ALIAS_AUTHOR, ALIAS_INNER_REVIEW } from '../cli/launch-refs'
import type { ModelRoutePort } from '../model-route.port'
import { versionOf, fingerprintOf } from './fingerprint'
import { composeGuardrail, type HostResolver } from './guardrail'
import type { RegistryContent } from './registry-file'

// The admission state machine (AGT.md §3): readRow -> exemptCheck -> rowCheck -> tierCheck ->
// routeCheck -> guardCheck -> admitted. Default deny: every path that does not reach `admitted`
// is a refusal with a FailureReason (all permanent -> config). Pure apart from the injected
// ports; the service around it records the audit row.

export interface AdmitDeps {
  content: RegistryContent | null // null: the file could not be read (twice)
  route: Pick<ModelRoutePort, 'routeIndependent'>
  purposes: () => Promise<ReadonlySet<string>>
  resolveHost: HostResolver
  adapter: (cli: CliFamily) => AgentCliPort | undefined
}

export type Decision =
  | {
      status: 'registered' | 'exempt'
      row: AgentRow
      cli: CliFamily
      model: string
      innerReviewerModel?: string
      purpose: string
      version: string
      fingerprint: string
      exemption?: string
      guardrail?: GuardrailProfile
      launch?: LaunchSpec
    }
  | {
      status: 'refused'
      reason: AgtFailureReason
      detail: string
      owner?: AgentOwner
      row?: AgentRow
    }

const refuse = (reason: AgtFailureReason, detail: string, row?: AgentRow): Decision => ({
  status: 'refused',
  reason,
  detail,
  ...(row?.owner ? { owner: row.owner } : {}),
  ...(row ? { row } : {}),
})

const IN_PROCESS_CLI = 'in-process'

// Which kinds a usage may be admitted under (AGT.md §2 AdmitRequest).
const KINDS_FOR_USAGE: Record<AgentUsage, AgentRow['kind'][]> = {
  attempt: ['pod'],
  lane: ['reviewer'],
  assist: ['in-process'],
  advisor: ['in-process'],
  textgen: ['in-process'],
  judge: ['in-process', 'reviewer'],
}

export function modelFor(
  content: RegistryContent,
  tier: string,
  cli: CliFamily,
): string | undefined {
  return content.tierTable.find((t) => t.tier === tier && t.cli === cli)?.model
}

/** The CLI family a request resolves to: the named one, or the row's only one. */
function cliOf(row: AgentRow, req: AdmitRequest): CliFamily | null {
  // A non-pod row runs in this process unless the caller names one of the CLIs the row lists (the
  // documentation agent's workspace calls). For a reviewer the named family is its author's, not its own.
  if (
    row.kind !== 'pod' &&
    row.cli.includes(IN_PROCESS_CLI) &&
    !(req.cliFamily && row.cli.includes(req.cliFamily))
  ) {
    return IN_PROCESS_CLI
  }
  if (req.cliFamily !== undefined) return req.cliFamily
  return row.cli.length === 1 ? row.cli[0] : null
}

export async function decide(req: AdmitRequest, deps: AdmitDeps): Promise<Decision> {
  const content = deps.content
  if (content === null)
    return refuse('core/agent:registry-unreadable', 'the agent registry could not be read')

  // readRow
  const loaded = content.rows.get(req.agentId)
  if (!loaded)
    return refuse('core/agent:unregistered', `agent "${req.agentId}" has no registry row`)
  if (loaded.invalid !== undefined) {
    return refuse(
      'core/agent:config-contradiction',
      `row "${req.agentId}" is invalid: ${loaded.invalid}`,
    )
  }
  const row = loaded.row
  const exempt = row.exemption !== undefined // exemptCheck: only registration is waived (K-115)

  if (!KINDS_FOR_USAGE[req.usage].includes(row.kind)) {
    return refuse(
      'core/agent:config-contradiction',
      `usage "${req.usage}" cannot run a ${row.kind} agent`,
      row,
    )
  }
  const cli = cliOf(row, req)
  if (cli === null) {
    return refuse(
      'core/agent:cli-not-allowed',
      `agent "${row.id}" lists several CLIs and the request names none`,
      row,
    )
  }

  // rowCheck
  if (!exempt) {
    if (!row.owner || row.owner.person.trim() === '') {
      return refuse('core/agent:no-owner', `agent "${row.id}" has no owner`, row)
    }
    const allowed = cli === IN_PROCESS_CLI || content.cliAllowList.includes(cli)
    if (!row.cli.includes(cli) || !allowed) {
      return refuse('core/agent:cli-not-allowed', `agent "${row.id}" may not run on "${cli}"`, row)
    }
  }

  // tierCheck: no default row, no budget input (K-121)
  let model = ''
  let innerReviewerModel: string | undefined
  if (row.kind === 'pod' && row.tuning) {
    const m = modelFor(content, row.tuning.modelTier, cli)
    if (m === undefined) {
      if (!exempt)
        return refuse(
          'core/agent:unknown-tier',
          `no model for tier ${row.tuning.modelTier} on ${cli}`,
          row,
        )
    } else model = m
    if (row.tuning.innerReviewerTier) {
      const im = modelFor(content, row.tuning.innerReviewerTier, cli)
      if (im === undefined) {
        if (!exempt) {
          return refuse(
            'core/agent:unknown-tier',
            `no model for inner reviewer tier ${row.tuning.innerReviewerTier} on ${cli}`,
            row,
          )
        }
      } else innerReviewerModel = im
    }
  }

  // routeCheck: runs for exempt rows too (K-115)
  const known = await deps.purposes()
  const missing = row.purposes.filter((p) => !known.has(p))
  if (missing.length > 0) {
    return refuse(
      'core/agent:purpose-unregistered',
      `purposes unknown to the model gateway: ${missing.join(', ')}`,
      row,
    )
  }
  // The purpose of the CLI this admission runs (`attempt-agent:<cli>`), else the row's first one.
  const purpose =
    row.purposes.find((p) => p.endsWith(`:${cli}`) && !p.startsWith('inner-review')) ??
    row.purposes[0] ??
    ''
  if (innerReviewerModel !== undefined) {
    if (
      innerReviewerModel === model ||
      !(await deps.route.routeIndependent(model, innerReviewerModel, purpose))
    ) {
      return refuse(
        'core/agent:same-model',
        `inner reviewer model ${innerReviewerModel} is not independent of ${model}`,
        row,
      )
    }
  }
  if (row.kind === 'reviewer' || (req.usage === 'judge' && req.authorAgentId !== undefined)) {
    // A reviewer judges someone: it must name whom, and its route must be independent of the author's.
    const author = req.authorAgentId ? content.rows.get(req.authorAgentId) : undefined
    const authorRow = author?.row
    if (!authorRow?.tuning) {
      return refuse(
        'core/agent:config-contradiction',
        `reviewer "${row.id}" names no usable author agent`,
        row,
      )
    }
    const authorCli = req.cliFamily ?? authorRow.cli[0]
    const authorModel = modelFor(content, authorRow.tuning.modelTier, authorCli)
    if (authorModel === undefined) {
      return refuse(
        'core/agent:unknown-tier',
        `no model for the author's tier on ${authorCli}`,
        row,
      )
    }
    // A reviewer row carries no model of its own; MGW routes its purpose, and the route is what must differ.
    if (!(await deps.route.routeIndependent(authorModel, purpose, purpose))) {
      return refuse(
        'core/agent:same-model',
        `reviewer purpose ${purpose} routes to the author's model ${authorModel}`,
        row,
      )
    }
  }

  // guardCheck
  let guardrail: GuardrailProfile | undefined
  if (row.kind === 'pod' || row.guardrail) {
    const g = await composeGuardrail(row, content.platformEgress, deps.resolveHost)
    if (!g.ok) return refuse(g.reason, g.detail, row)
    guardrail = g.profile
  }

  // admitted: fingerprint and (for an Attempt) the LaunchSpec
  const { version, fingerprint } = versionOf(
    fingerprintOf({ row, baseDir: content.baseDir, cli, model, innerReviewerModel }),
  )
  let launch: LaunchSpec | undefined
  if (req.usage === 'attempt' && row.tuning) {
    const adapter = deps.adapter(cli)
    if (!adapter) return refuse('core/agent:cli-not-allowed', `no adapter for "${cli}"`, row)
    const t = row.tuning
    const ctx: AttemptContext = {
      prompt: req.prompt ?? '',
      tools: t.tools,
      mcp: t.mcp,
      budget: { tokens: t.budget.tokens, durationSec: t.budget.durationSec },
      modelAlias: ALIAS_AUTHOR,
      innerLoop: t.innerLoop,
      ...(t.innerLoop === 'none' ? {} : { innerReviewerAlias: ALIAS_INNER_REVIEW }),
      ...(t.variant ? { variant: t.variant } : {}),
      subagents: t.subagents,
      mcpServers: Object.fromEntries(t.mcp.map((n) => [n, content.mcpServers[n]])),
      ...(req.lanes ? { lanes: req.lanes } : {}),
      ...(req.panelCommand ? { panelCommand: req.panelCommand } : {}),
      ...(req.subscriptionLogin ? { subscriptionLogin: true } : {}),
    }
    let built: LaunchSpec | { refused: 'core/agent:blind-run' }
    try {
      built = adapter.buildLaunch(ctx)
    } catch (err) {
      return refuse(
        'core/agent:config-contradiction',
        `the adapter refused the launch: ${(err as Error).message}`,
        row,
      )
    }
    if ('refused' in built)
      return refuse(built.refused, `${cli} would launch without a model-token reference`, row)
    launch = built
  }

  return {
    status: exempt ? 'exempt' : 'registered',
    row,
    cli,
    model,
    ...(innerReviewerModel === undefined ? {} : { innerReviewerModel }),
    purpose,
    version,
    fingerprint,
    ...(row.exemption ? { exemption: `${row.exemption.kind}: ${row.exemption.reason}` } : {}),
    ...(guardrail ? { guardrail } : {}),
    ...(launch ? { launch } : {}),
  }
}
