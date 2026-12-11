import type {
  AgentCliPort,
  AttemptContext,
  LaunchSpec,
  TokenUsage,
  UnifiedEvent,
} from '../agt.types'
// The Pod-side variable the model token travels in. Not HARNESS_*: the runner refuses a launch that sets
// those (core/runner:harness-var-override). opencode reads it only through the config's `{env:...}`.
export const OPENCODE_POD_KEY_ENV = 'AIW_OPENCODE_API_KEY'
// The MGW base URL, likewise by `{env:...}`: the runner expands `@backend` only in a whole env value.
export const OPENCODE_POD_BASE_ENV = 'AIW_MGW_OPENAI_BASE'
import { AUTHOR_AGENT, COORDINATOR_AGENT, innerLoopAgents } from './inner-loop'
import {
  ALIAS_INNER_REVIEW,
  MGW_OPENAI_BASE,
  MODEL_TOKEN_REF,
  PROMPT_FILE,
  SESSION_ID_SHAPES,
  STOP_SEQUENCE,
  assertSessionId,
  launchesBlind,
} from './launch-refs'
import { translatePermission } from './opencode-permission'

// The executable this adapter spawns: what must exist on PATH inside the runner image.
export const OPENCODE_BIN = 'opencode'

// The provider entry name the MGW endpoint is declared under in opencode's config; model names under
// it are the aliases the model token is scoped to (MGW maps each to its route; the Pod learns no model).
const GATEWAY_PROVIDER = 'aiw'

/**
 * `{"provider":{"<provider>":{"models":{"<model>":{}}}}}` for a `<provider>/<model>` id, or '' when it
 * names no provider. Declaring the model makes opencode pass the id straight to the provider instead of
 * failing with ProviderModelNotFoundError when its catalogue is older (measured 2026-09-28). `requestTimeoutMs`
 * replaces opencode's own 300 s request cut (measured: a long planning turn was cut with zero tokens).
 */
export function modelDeclaration(model: string | undefined, requestTimeoutMs?: number): string {
  const slash = model?.indexOf('/') ?? -1
  if (!model || slash <= 0 || slash === model.length - 1) return ''
  const options = requestTimeoutMs ? { options: { timeout: requestTimeoutMs } } : {}
  return JSON.stringify({
    provider: { [model.slice(0, slash)]: { models: { [model.slice(slash + 1)]: {} }, ...options } },
  })
}

/**
 * opencode (`opencode run --format json`). The credential never appears in the config: the provider's
 * apiKey is `{env:AIW_OPENCODE_API_KEY}`, itself a reference to the model-token file. One instance
 * per Attempt for `parseEvent` (inner-revision counter).
 */
export class OpenCodeAdapter implements AgentCliPort {
  readonly cliFamily = 'opencode'
  readonly credentialEnv = [OPENCODE_POD_KEY_ENV] as const

  private authorStarts = 0
  private revisions = 0

  buildLaunch(ctx: AttemptContext): LaunchSpec | { refused: 'core/agent:blind-run' } {
    const model = `${GATEWAY_PROVIDER}/${ctx.modelAlias}`
    const reviewerAlias = ctx.innerReviewerAlias ?? ALIAS_INNER_REVIEW
    const aliases = ctx.innerLoop === 'none' ? [ctx.modelAlias] : [ctx.modelAlias, reviewerAlias]
    const agents =
      ctx.innerLoop === 'none'
        ? null
        : innerLoopAgents(ctx.innerLoop, model, `${GATEWAY_PROVIDER}/${reviewerAlias}`, ctx.lanes)
    const mcp = Object.fromEntries(
      ctx.mcp.map((n) => [n, ctx.mcpServers?.[n]]).filter(([, v]) => v !== undefined),
    ) as Record<string, { url: string; tools: string[] }>
    if (ctx.mcp.length !== Object.keys(mcp).length)
      throw new Error('an mcp server named in the launch is not declared')
    const { permission, unexpressible } = translatePermission(ctx.tools, mcp)
    const requestTimeoutMs = ctx.budget.durationSec * 1000
    const config = {
      provider: {
        [GATEWAY_PROVIDER]: {
          npm: '@ai-sdk/openai-compatible',
          name: GATEWAY_PROVIDER,
          options: {
            baseURL: `{env:${OPENCODE_POD_BASE_ENV}}`,
            apiKey: `{env:${OPENCODE_POD_KEY_ENV}}`,
            timeout: requestTimeoutMs,
          },
          models: Object.fromEntries(aliases.map((a) => [a, {}])),
        },
      },
      // Keep opencode from picking any other provider, for its title and summary calls included.
      enabled_providers: [GATEWAY_PROVIDER],
      small_model: model,
      ...(agents === null ? {} : { agent: agents }),
      // Allowlist translated to opencode's per-tool rules, and MCP servers (config-only in opencode):
      // carried in the config itself, so the runner writes no opencode-specific file.
      permission,
      ...(Object.keys(mcp).length
        ? {
            mcp: Object.fromEntries(
              Object.entries(mcp).map(([n, d]) => [
                n,
                { type: 'remote', url: d.url, enabled: true },
              ]),
            ),
          }
        : {}),
    }
    const env: Record<string, string> = {
      // By reference, in env and not argv: argv is visible to `ps` and the Job manifest.
      [OPENCODE_POD_KEY_ENV]: MODEL_TOKEN_REF,
      [OPENCODE_POD_BASE_ENV]: MGW_OPENAI_BASE,
      // Tool kinds the allowlist cannot express (informational; logged by whoever reads the launch).
      ...(unexpressible.length ? { AIW_OPENCODE_UNEXPRESSIBLE: unexpressible.join(',') } : {}),
      // Merged with any config file opencode finds, so neither replaces the other.
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    }
    if (launchesBlind(this.credentialEnv, env)) return { refused: 'core/agent:blind-run' }
    const prompt = ctx.variant === undefined ? ctx.prompt : `/${ctx.variant}\n${ctx.prompt}`
    return {
      // No message argument: `opencode run` takes a non-terminal stdin as the message (PROMPT_FILE).
      // `--auto` is deliberately not passed: it points the opposite way from an allowlist.
      argv: [
        OPENCODE_BIN,
        'run',
        ...(agents ? ['--agent', COORDINATOR_AGENT] : []),
        '--model',
        model,
        '--format',
        'json',
      ],
      env,
      files: [{ path: PROMPT_FILE, content: prompt }],
      sessionIdShape: SESSION_ID_SHAPES.opencode,
      modelAlias: ctx.modelAlias,
    }
  }

  resumeSpec(sessionId: string, ctx: AttemptContext): LaunchSpec {
    assertSessionId(SESSION_ID_SHAPES.opencode, sessionId)
    const spec = this.buildLaunch({ ...ctx, variant: undefined })
    if ('refused' in spec) throw new Error(spec.refused)
    return { ...spec, argv: [...spec.argv, '--session', sessionId] }
  }

  stopInnerLoop(): { signal: 'SIGINT' | 'stdin'; payload?: string } {
    return { signal: 'SIGINT' }
  }

  stopSequence(): { signal: string; afterMs: number }[] {
    return STOP_SEQUENCE
  }

  parseEvent(line: string): UnifiedEvent[] {
    const trimmed = line.trim()
    if (trimmed === '') return []
    let p: Record<string, unknown>
    try {
      const v = JSON.parse(trimmed) as unknown
      if (v === null || typeof v !== 'object' || Array.isArray(v)) return []
      p = v as Record<string, unknown>
    } catch {
      return []
    }
    // opencode 1.18.11 puts the counters on `part`; both shapes are accepted.
    const part = (typeof p.part === 'object' && p.part !== null ? p.part : {}) as {
      id?: unknown
      messageID?: unknown
      reason?: unknown
      tool?: unknown
      state?: { input?: { subagent_type?: unknown } }
      tokens?: {
        total?: number
        input?: number
        output?: number
        cache?: { read?: number; write?: number }
      }
    }
    if (p.type === 'step_start') return [{ type: 'turn-start' }]
    const tokens = (p.tokens ?? part.tokens) as typeof part.tokens
    if (p.type === 'step_finish') {
      const out: UnifiedEvent[] = []
      if (tokens && typeof tokens.total === 'number') {
        const n = (v: unknown): number =>
          typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0
        const usage: TokenUsage = {
          input: n(tokens.input),
          output: n(tokens.output),
          cacheRead: n(tokens.cache?.read),
          cacheWrite: n(tokens.cache?.write),
        }
        // step_finish fires once per step with that step's own counters; its id names the message.
        const id = part.messageID ?? part.id
        out.push({
          type: 'usage-delta',
          messageId: typeof id === 'string' && id ? id : `step:${trimmed.length}:${tokens.total}`,
          usage,
        })
      }
      // `finish: unknown` is a request the provider or opencode cut (measured: 300 s default, zero tokens).
      out.push({
        type: part.reason === 'unknown' || part.reason === 'error' ? 'stream-cut' : 'turn-end',
      })
      return out
    }
    if (p.type === 'tool_use' && part.tool === 'task') {
      const sub = part.state?.input?.subagent_type
      if (typeof sub === 'string') {
        const out: UnifiedEvent[] = [{ type: 'subagent', name: sub }]
        if (sub === AUTHOR_AGENT && ++this.authorStarts > 1)
          out.push({ type: 'inner-revision', n: ++this.revisions })
        return out
      }
    }
    return [{ type: 'cli-event', name: String(p.type ?? 'unknown'), data: p }]
  }
}
