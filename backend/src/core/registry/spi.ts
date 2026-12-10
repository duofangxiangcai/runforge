import type { Attribution } from '../audit/audit.store'
import type { Identity } from '../governance/identity'
import type { AgentDescriptor, ConnectorDescriptor } from './descriptor'
import { errorMessage } from '../util/error-message'

// The two service-provider interfaces (DESIGN-0014-D §The two SPIs). The axes play opposite roles —
// a connector *provides* tools, an agent *consumes* them — so they are deliberately separate
// contracts rather than one merged interface. Both are realised by mock providers in the demo and by
// real providers behind the `mock|real` seam, against the *same* contract.

// The call context threaded through every governed invocation (mirrors the gateway's CallContext but
// kernel-local so core/registry does not depend on the gateway module).
export interface CallContext {
  identity: Identity
  runId?: string
  attribution?: Attribution
  fresh?: boolean // bypass the connector read cache when the caller needs a guaranteed-fresh read
}

// One declared argument of a tool, flattened out of the tool's JSON Schema by whoever builds the
// `ToolDef` (see `agent/gateway-port.ts`, which reads the same schema `tools/list` advertises and
// `validateToolInput` enforces). Flattened rather than passed through as a schema because the only
// question this side asks is "what may I put here, and must I": a consumer that wanted to validate
// would be duplicating the gateway's job, and the gateway is the thing that refuses.
export interface ToolParam {
  name: string
  required: boolean
  type?: string
  // May this argument be filled from the RUN's free text (its `input.text`, else its prompt)? The
  // CONTRACT answers this, never a guess from the type — `kb.read.documentId`, `docs.route.repo` and
  // `docs.read.path` are all required strings too, and a ticket body is not an id, a repository or a
  // path. Exactly one property in the shipped table carries it (`kb.search.q`).
  fromRunText?: boolean
}

// A tool's public contract as a connector exposes it — the curated, namespaced surface, never a handler.
export interface ToolDef {
  name: string // external, namespaced id (stable across upstream swaps)
  kind: 'read' | 'write'
  action: string // governance verb the envelope audits / bounded-write-checks
  title: string
  // The declared arguments, when the tool declares any. ABSENT is not "no arguments" — it is "no
  // contract to project onto", and `walkToolset` treats the two differently: see there.
  params?: ToolParam[]
}

export interface ToolResult {
  tool: string
  outcome: 'ok'
  data: unknown
}

// The governed surface object handed to an agent (DESIGN-0014-D §Technology). An `AgentProvider`
// reaches backends *only* through this port, so every write it makes still passes the one envelope.
export interface ToolGateway {
  list(): ToolDef[]
  invoke(
    tool: string,
    input: Record<string, unknown> | undefined,
    ctx: CallContext,
  ): Promise<ToolResult>
}

// Connector axis — a provider of backend tools.
export interface BackendConnector {
  descriptor(): ConnectorDescriptor
  tools(): ToolDef[]
  invoke(
    tool: string,
    input: Record<string, unknown> | undefined,
    ctx: CallContext,
  ): Promise<ToolResult>
}

export interface RunRequest {
  prompt: string
  input?: Record<string, unknown>
}

export interface RunStep {
  tool: string
  // `'ok'` used to be the only value this could take, which made the field unable to say the one
  // thing worth saying. A tool's DECLARED argument contract is not the run's input: kb.search wants
  // `q`, a run carries a ticket. The gateway used to turn that mismatch into `{hits: []}` and this
  // loop recorded `ok` — a step that says "I searched the knowledge base and it had nothing" about a
  // search that never happened (design 2026-08-04 §6.1). The gateway now refuses it at the door, and
  // a refused step is recorded as what it was.
  //
  // `'skipped'` is the third answer, and it is NOT a weaker `'error'`: a tool whose required
  // arguments this run has no value for was never a failed call, it was a call that should not have
  // been made. Recording it as an error blamed the tool for the loop's own behaviour, and left the
  // audit trail of a demo run full of refusals.
  outcome: 'ok' | 'error' | 'skipped'
  // Present on an `error` step (the refusal's own sentence, the only thing that says WHICH argument
  // was wrong) and on a `skipped` one (which declared argument this run could not supply).
  reason?: string
}

export interface RunResult {
  agent: string
  steps: RunStep[]
  output: unknown
}

// Agent axis — a consumer that runs *through* a (filtered) ToolGateway.
export interface AgentProvider {
  descriptor(): AgentDescriptor
  run(req: RunRequest, gateway: ToolGateway, ctx: CallContext): Promise<RunResult>
}

// The run's free text, as an argument may receive it: the caller's own text if it sent one, else the
// prompt. Blank is treated as absent — `''` and `'   '` are precisely the values the gateway's
// validator refuses on a required string, so projecting one would only move the refusal a layer down
// and turn a skip that names the problem into an error that does not.
function runText(req: RunRequest): string | undefined {
  const text = typeof req.input?.text === 'string' ? req.input.text : req.prompt
  return text.trim() ? text : undefined
}

// Build one tool's arguments FROM ITS OWN CONTRACT, out of the run.
//
// The defect this replaces: both providers handed the whole run input to every bound tool. A run
// carries a ticket; `kb.search` wants `q`. So every tool declaring a required argument the run does
// not carry was called anyway, and — once the gateway started refusing at the door — recorded as a
// failed step. Every demo run's audit trail filled with refusals that say nothing about the tool.
//
// A tool with NO declared contract keeps the old behaviour deliberately: the mock relays read the run
// input directly (`str(ctx.input, 'id', 'REL-1001')`), so projecting onto an empty contract would
// hand them `{}` and silently collapse every demo run onto its defaults. Absent params means "no
// contract to project onto", never "this tool takes nothing".
function argumentsFor(
  tool: ToolDef,
  req: RunRequest,
): { args: Record<string, unknown> | undefined; missing: string[] } {
  if (!tool.params) {
    return { args: req.input, missing: [] }
  }
  const args: Record<string, unknown> = {}
  for (const param of tool.params) {
    const supplied = req.input?.[param.name]
    if (supplied !== undefined && supplied !== null) {
      args[param.name] = supplied
    } else if (param.fromRunText) {
      // Only where the contract says so, and never over a value the run named explicitly: the run
      // said what it wanted.
      const text = runText(req)
      if (text !== undefined) args[param.name] = text
    }
  }
  const missing = tool.params.filter((p) => p.required && args[p.name] === undefined)
  return { args, missing: missing.map((p) => p.name) }
}

// The tool loop both agent providers run — ONE function because they are twins: the same `for` over
// the same filtered surface. Written twice, a fix like this one lands on one side and the other keeps
// recording a false `ok` (the failure family this branch has hit repeatedly).
//
// Three outcomes, all of them the truth about one tool: `ok`, `error` (the gateway refused or the
// tool failed — the walk continues, because the run's output comes from the model / the deterministic
// transform and not from this loop), and `skipped` (this run has no value for an argument the tool
// requires, so its door is never knocked on).
export async function walkToolset(
  gateway: ToolGateway,
  req: RunRequest,
  ctx: CallContext,
): Promise<RunStep[]> {
  const steps: RunStep[] = []
  for (const tool of gateway.list()) {
    const { args, missing } = argumentsFor(tool, req)
    if (missing.length > 0) {
      steps.push({
        tool: tool.name,
        outcome: 'skipped',
        // Every missing argument, not just the first: whoever fixes the one reported would otherwise
        // learn about the second only on the next cycle.
        reason: `${tool.name}: this run supplies no ${missing.map((m) => `"${m}"`).join(', ')}`,
      })
      continue
    }
    try {
      const result = await gateway.invoke(tool.name, args, ctx)
      steps.push({ tool: tool.name, outcome: result.outcome })
    } catch (err) {
      steps.push({
        tool: tool.name,
        outcome: 'error',
        reason: errorMessage(err),
      })
    }
  }
  return steps
}

// Filter a ToolGateway to an agent's `toolset` (DESIGN-0014-D: "each agent receives a ToolGateway
// filtered to its toolset"). The view lists only the intersection and refuses to invoke anything
// outside the toolset — an agent cannot reach a tool it was not bound to, even if it knows the name.
export function filterGateway(gateway: ToolGateway, toolset: string[]): ToolGateway {
  const allow = new Set(toolset)
  return {
    list: () => gateway.list().filter((t) => allow.has(t.name)),
    invoke: (tool, input, ctx) => {
      if (!allow.has(tool)) {
        return Promise.reject(new Error(`Tool not in agent toolset: ${tool}`))
      }
      return gateway.invoke(tool, input, ctx)
    },
  }
}
