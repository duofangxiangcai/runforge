import { randomUUID } from 'node:crypto'
import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Optional,
} from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { parseEnvNumber } from '../core/util/env-number'
import type { Identity } from '../core/governance/identity'
import { PromptService } from '../core/prompts/prompt.service'
import { MockAgentProvider } from '../core/registry/mock-agent-provider'
import type { AgentDescriptor } from '../core/registry/descriptor'
import type { AgentProvider } from '../core/registry/spi'
import {
  GatewayRefusal,
  MODEL_GATEWAY,
  type CallContext as GatewayCallContext,
  type ModelGateway,
} from '../core/ai-provider'
import { selectStreamer } from '../core/kb/answer/provider-selection'
import { ToolGatewayService } from '../gateway/tool-gateway.service'
import { TextGenAgentProvider } from './textgen-agent-provider'
import { AgentCatalog } from './agent-catalog'
import type {
  BindingOverride,
  Capability,
  ResolvedBinding,
  ResultKind,
  RunRecord,
} from './agent-shape'
import {
  asDiagramType,
  buildDiagramArtifact,
  diagramArtifactFromModelText,
} from './diagram-artifact'
import { stampAttribution } from './attribution'
import { BindingStore } from './binding.store'
import { resolveBinding } from './binding'
import { gatewayPort } from './gateway-port'
import { planOutcome } from './outcome'
import { RunStore } from './run.store'
import type { ClassifiableResult } from './sensitive'
import { errorMessage } from '../core/util/error-message'

// One queued unit of work — the run's own identity/agent/binding/input, captured at `start()` time so
// a later `pump()` call (triggered by a DIFFERENT `start()`) can never substitute another run's data.
interface PendingJob {
  runId: string
  identity: Identity
  agent: AgentDescriptor
  binding: ResolvedBinding
  input: Record<string, unknown>
}

export interface StartRunInput {
  capability: Capability
  identity: Identity
  override?: BindingOverride
  input?: Record<string, unknown>
  sensitiveHint?: boolean // the caller flags a task it knows is sensitive → force local + gate the result
}

// Each task type's result shape (DESIGN-0015) — only `code`-producing tasks can carry a sensitive
// change and therefore escalate.
const RESULT_KIND: Record<Capability, ResultKind> = {
  diagram: 'diagram',
  'test-gen': 'code',
  'code-review': 'text',
  commit: 'text',
  'ticket-create-assist': 'requirements',
}

// The executor (DESIGN-0015 §Executor) — a run queue + worker pool with a concurrency cap. A run is
// created `queued` and returned immediately; a worker resolves the binding, picks the `AgentProvider`
// (the `mock|real` seam), and runs it through a `ToolGateway` filtered to the agent's toolset, bound
// to the run's `correlationId` so every tool the agent uses passes the one governance envelope and is
// audited under that id (REQ-0021 trace). The result is classified: a sensitive code change is
// **escalated** (never `ai-auto`); anything else is **written back** through one bounded governed write
// — never advancing ticket status.
@Injectable()
export class AgentExecutor {
  // Concurrency cap + backpressure (DESIGN-0015 §Non-functional; sized to model rate limits in prod).
  // AGENT_MAX_CONCURRENCY / AGENT_MAX_PENDING; a value nobody could mean falls back to the default.
  private readonly maxConcurrency: number
  // Backpressure: runs waiting beyond this are refused at `start()` instead of queueing without bound.
  private readonly maxPending: number
  private active = 0
  // Each queued entry carries its OWN identity/agent/binding/input — never the latest `start()`
  // caller's. A run dequeued later than it was created (exactly what happens once `active ===
  // maxConcurrency`) must still execute as the principal that requested it, or the governed gateway
  // envelope and the write-back land on the wrong person.
  private readonly pending: PendingJob[] = []
  private idleWaiters: Array<() => void> = []

  constructor(
    private readonly bindings: BindingStore,
    private readonly runs: RunStore,
    private readonly catalog: AgentCatalog,
    private readonly prompts: PromptService,
    private readonly gateway: ToolGatewayService,
    @Optional() config?: ConfigService,
    // Every model run goes through the gateway; without one (composed specs that never run a model)
    // a run that needs a model fails by name.
    @Optional() @Inject(MODEL_GATEWAY) private readonly modelGateway?: ModelGateway,
  ) {
    this.maxConcurrency = parseEnvNumber(config?.get<string>('AGENT_MAX_CONCURRENCY'), 2, {
      integer: true,
      min: 1,
    })
    this.maxPending = parseEnvNumber(config?.get<string>('AGENT_MAX_PENDING'), 100, {
      integer: true,
      min: 1,
    })
  }

  // Create a run (queued) and schedule it. Returns immediately — completion streams via the run store.
  start(req: StartRunInput): RunRecord {
    const binding = resolveBinding(req.capability, this.bindings.get(req.capability), req.override)
    const agent = this.catalog.resolve(binding.agentId)
    if (!agent) {
      throw new BadRequestException(`Unknown or unavailable agent: ${binding.agentId}`)
    }
    // Location rule: a sensitive / local-only task offers and forces local agents only.
    const forceLocal = binding.localOnly || req.sensitiveHint === true
    if (forceLocal && agent.location !== 'local') {
      throw new BadRequestException(
        `Sensitive/local-only task requires a local agent — "${agent.id}" is ${agent.location}`,
      )
    }

    if (this.pending.length >= this.maxPending) {
      throw new HttpException(
        `The agent run queue is full (${this.maxPending} runs waiting); try again later`,
        HttpStatus.TOO_MANY_REQUESTS,
      )
    }

    const record = this.runs.create({
      capability: req.capability,
      agentId: binding.agentId,
      bindingSnapshot: binding,
      attribution: stampAttribution(binding),
      status: 'queued',
      correlationId: randomUUID(),
      startedAt: new Date().toISOString(),
      startedBy: req.identity.username,
    })

    this.pending.push({
      runId: record.id,
      identity: req.identity,
      agent,
      binding,
      // Shallow-copied, not aliased: a `PendingJob` is meant to carry its own data (see the comment
      // on the interface above), and `req.input` alone still hands the queue the CALLER's
      // object. A shallow copy closes that for the top level only -- a nested object or array inside
      // `input` is still shared with whatever the caller does with it after `start()` returns.
      input: { ...req.input },
    })
    this.pump()
    return record
  }

  // Resolve when no run is queued or running — for tests and graceful shutdown (backpressure drain).
  whenIdle(): Promise<void> {
    if (this.active === 0 && this.pending.length === 0) {
      return Promise.resolve()
    }
    return new Promise((resolve) => this.idleWaiters.push(resolve))
  }

  // Takes no arguments on purpose: every job it dequeues carries its own identity/agent/binding/
  // input, so `pump()` never has "the caller's" data to (mis)apply to someone else's run. Called both
  // from `start()` (a new job may fit the freed-up cap immediately) and from a worker's `finally` (a
  // worker finishing is the other event that can free up room) — that second call site is what fixes
  // the starvation: without it, a queued run only ever ran when a later, unrelated `start()` happened
  // to re-pump it, and never at all once no further run was started.
  private pump(): void {
    while (this.active < this.maxConcurrency && this.pending.length > 0) {
      const job = this.pending.shift() as PendingJob
      this.active++
      void this.process(job.runId, job.identity, job.agent, job.binding, job.input).finally(() => {
        this.active--
        // Re-pump BEFORE resolving idle waiters: a freed slot may immediately pick up the next queued
        // job, and `whenIdle()` must not resolve while that job is (about to be) running. Resolving
        // waiters first — or re-pumping after clearing `idleWaiters` — would let `whenIdle()` settle
        // with work still pending/about to start.
        this.pump()
        if (this.active === 0 && this.pending.length === 0) {
          const waiters = this.idleWaiters
          this.idleWaiters = []
          for (const w of waiters) {
            w()
          }
        }
      })
    }
  }

  private async process(
    runId: string,
    identity: Identity,
    agent: AgentDescriptor,
    binding: ResolvedBinding,
    input: Record<string, unknown>,
  ): Promise<void> {
    const current = this.runs.get(runId)
    if (!current) {
      return
    }
    const correlationId = current.correlationId
    const attribution = current.attribution
    this.runs.transition(runId, { status: 'running' })

    try {
      // Prompt resolved from REQ-0023 by entry point (+ default locale). A maintenance gap surfaces
      // as a run error, never a silent empty prompt.
      const prompt = this.prompts.lookup(binding.promptRef).content

      // The agent reaches backends only through this governed, toolset-filtered gateway, bound to the
      // run's identity + correlationId + attribution — it cannot widen its own authority.
      const port = gatewayPort(this.gateway, { identity, runId: correlationId, attribution })
      const provider = this.providerFor(agent)
      const result = await provider.run({ prompt, input }, port, {
        identity,
        runId: correlationId,
        attribution,
      })
      // The real (model-backed) provider returns its generation as `output.text`; surface it on the
      // run so the AI Tools result renders the actual AI answer (the mock returns no text).
      const aiText = extractText(result.output)

      // The diagram capability is a DRAFT-ONLY creative step (DESIGN-0007): the run produces an
      // editable diagram-as-code + annotation artifact and writes NOTHING back — nothing leaves the
      // tool until a human hits Attach. So it never takes the classify/write-back path the other
      // capabilities use (which would both 404 on the relay write and return the wrong result shape).
      if (binding.capability === 'diagram') {
        const idea = str(input.idea, '')
        const diagramType = asDiagramType(input.diagramType)
        // Prefer the model's creative output (the creative step IS the AI step — DESIGN-0007); fall
        // back to the deterministic generator only when no model ran or its answer wasn't usable.
        const fromModel = diagramArtifactFromModelText(idea, diagramType, aiText)
        const artifact = fromModel ?? buildDiagramArtifact(idea, diagramType)
        this.runs.transition(runId, {
          status: 'done',
          summaryStatus: `Diagram draft generated (${artifact.diagramType}, ${fromModel ? 'ai' : 'deterministic'})`,
          resultRef: { kind: 'diagram', ...artifact, text: aiText },
          finishedAt: new Date().toISOString(),
        })
        return
      }

      // Classify the result and decide the outcome (escalate sensitive code vs bounded write-back).
      const classifiable: ClassifiableResult = {
        kind: RESULT_KIND[binding.capability],
        areas: toStringArray(input.areas),
        content: [JSON.stringify(input), JSON.stringify(result.output)].join('\n'),
      }
      const outcome = planOutcome(binding.capability, classifiable)

      if (outcome.kind === 'escalate') {
        this.runs.transition(runId, {
          status: 'escalated',
          summaryStatus: 'Escalated to human review (sensitive change)',
          outcomeReason: outcome.reason,
          resultRef: { kind: classifiable.kind, areas: outcome.areas, text: aiText },
          finishedAt: new Date().toISOString(),
        })
        return
      }

      // Bounded, attributed write-back through one governed tool — never advancing ticket status.
      const write = await this.gateway.invoke({
        identity,
        tool: outcome.tool,
        input: writeBackInput(outcome.tool, outcome.summary, input),
        runId: correlationId,
        attribution,
      })

      this.runs.transition(runId, {
        status: 'done',
        summaryStatus: outcome.summary,
        resultRef: {
          writeKind: outcome.writeKind,
          tool: outcome.tool,
          write: write.data,
          text: aiText,
        },
        finishedAt: new Date().toISOString(),
      })
    } catch (err) {
      // Only a run still `running` can move to `error`. A run that is gone, or already settled, must
      // not make this handler throw too: `pump()` schedules `process()` with no rejection handler, so
      // a second throw here would be an unhandled rejection.
      if (this.runs.get(runId)?.status === 'running') {
        this.runs.transition(runId, {
          status: 'error',
          summaryStatus: 'Run failed',
          outcomeReason: errorMessage(err),
          finishedAt: new Date().toISOString(),
        })
      }
    }
  }

  // The `mock|real` executor seam, decided by the gateway's route for the `agent-executor` purpose
  // (a descriptor projected from a provider row pins that provider and model). The in-process mock
  // runs only when the route names it; an unassigned purpose or a refused route throws the refusal.
  private providerFor(agent: AgentDescriptor): AgentProvider {
    const gw = this.modelGateway
    if (!gw) {
      throw new Error(`No model gateway configured: ${agent.id}`)
    }
    const ctx: GatewayCallContext = {
      purpose: 'agent-executor',
      pin: pinOf(agent),
      localOnly: agent.localOnly === true ? true : undefined,
    }
    const route = gw.routeOf(ctx)
    if (route instanceof GatewayRefusal) {
      throw route
    }
    if (route.providerId === 'mock') {
      return new MockAgentProvider(agent)
    }
    // A login-CLI route has no in-process HTTP call: the seam runs the claude CLI for it.
    const streamer = route.wire === 'cli' ? selectStreamer(gw, ctx) : gw.streamer(ctx)
    return new TextGenAgentProvider(agent, (system, userText) =>
      collectStream(streamer({ system, userText })),
    )
  }
}

// `providerToDescriptors` ids are `<providerId>:<modelId>`; a seeded or manifest descriptor has no
// such pair and follows the purpose's route.
function pinOf(agent: AgentDescriptor): GatewayCallContext['pin'] {
  const at = agent.id.indexOf(':')
  if (agent.provider === 'mock' || at <= 0 || !agent.tags.includes('ai-provider')) {
    return undefined
  }
  return { providerId: agent.id.slice(0, at), modelId: agent.id.slice(at + 1) }
}

// Drain a token streamer (REQ-0030) into the single string the TextGenAgentProvider's GenerateFn
// returns — the run loop is one-shot, so we collect the whole stream.
async function collectStream(stream: AsyncIterable<string>): Promise<string> {
  let out = ''
  for await (const delta of stream) {
    out += delta
  }
  return out
}

// The generated text the real provider surfaces as `output.text`, if any (the mock returns none).
function extractText(output: unknown): string | undefined {
  if (output && typeof output === 'object' && 'text' in output) {
    const text = (output as { text: unknown }).text
    if (typeof text === 'string' && text.trim()) return text
  }
  return undefined
}

function writeBackInput(
  tool: string,
  summary: string,
  input: Record<string, unknown>,
): Record<string, unknown> {
  if (tool === 'gitlab.mr.comment') {
    const { project, iid } = input
    if (typeof project !== 'string' || typeof iid !== 'string' || !project.trim() || !iid.trim()) {
      throw new Error('Write-back needs input.project and input.iid; none were given')
    }
    return { project: project.trim(), iid: iid.trim(), note: `[agent draft MR] ${summary}` }
  }
  // erpnext.thread.post: a comment on the ticket the run was started for. No default target: a write
  // to a ticket nobody named is a write to the wrong ticket.
  const ticketId = input.ticketId
  if (typeof ticketId !== 'string' || !ticketId.trim()) {
    throw new Error('Write-back needs input.ticketId; none was given')
  }
  return { id: ticketId.trim(), text: summary }
}

function str(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback
}

function toStringArray(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    return value.filter((v): v is string => typeof v === 'string')
  }
  return undefined
}
