import { Logger } from '@nestjs/common'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { validateToolInput } from './mcp-arg-validation'
import { PERSON_ONLY_TOOLS } from './mcp-login'
import { descriptionFor, inputSchemaFor } from './mcp-tool-schemas'
import type { AttemptLedger } from './attempt-ledger'
import { asAgent, MCP_SERVICE_USERNAME, type Identity } from '../../core/governance/identity'
import type { CallContext, ToolAxis, ToolDescriptor, ToolResult } from '../tool'
import type { ToolGatewayService } from '../tool-gateway.service'

// This file is a factory function, not a provider, so there is no injected logger to reach for and
// nothing that carries a class name — the one line the budget needs to say out loud gets its own
// module-level logger, named for the surface an operator reads it as.
const logger = new Logger('McpServer')

// Identity (design §6). The 2026-08-04 decision is that MCP does not yet enforce per-user
// permissions — and that **is** the current default behaviour, at zero code cost:
// KbVisibilityService assembles with no governed sources, so `isVisible()` is constantly true.
//
// What must not happen is welding that decision shut. This layer passes `username` exactly as any
// other caller does, bound for now to a fixed service principal; switching on real identity later
// changes the `governedSources` injection point, not this call chain. The reason is AWS AgentCore's
// concrete counter-example (design §7.4): exporting a Bedrock knowledge base does not carry IAM
// identity down as a document-level user, so unless the application explicitly sends `userContext`
// the retrieval layer **silently skips** per-user filtering and returns documents the caller was
// never meant to see. No error — just the wrong documents. A missing-parameter authorization bypass
// fails quietly, so we would rather send a placeholder name than send nothing.
//
// Frozen, and typed `Readonly` so the compiler refuses a write as well: this is the identity every
// call over this transport runs under and is stamped into every audit record the endpoint writes.
// A single mutation anywhere in the process would silently re-attribute all of them, and the schemas
// beside it are already handed out as copies for the same reason.
export const MCP_PRINCIPAL: Readonly<Identity> = Object.freeze({
  username: MCP_SERVICE_USERNAME,
  role: 'service',
  via: 'agent' as const,
})

export const MCP_SERVER_INFO = { name: 'example-knowledge', version: '0.1.0' }

// Resource URI of the documentation source list (design §4: mounted at startup, budget <2k tokens).
export const DOCS_SOURCES_URI = 'docs://sources'

// The tool backing that resource. Named once so the `resources/list` guard and the `resources/read`
// handler cannot disagree about which tool has to exist.
const DOCS_SOURCES_TOOL = 'docs.sources'

// Tools an attempt may still call once it is past its hard retrieval ceiling.
//
// The budget exists to stop paying for reranks, not to strand work already paid for. `kb.read`
// expands a citation a `kb.search` hit already returned: it runs no reranker, so refusing it saves
// nothing, and an attempt that has bought its search results and cannot then read the document it
// found fails instead of finishing with what it bought. `kb.search` stays gated — it is the tool
// that spends.
//
// A frozen ARRAY for the reason MCP_TOOL_AXES gives above: `Object.freeze` does not reach a Set's
// internal data, so a frozen Set still accepts `.add()` — and one `.add('kb.search')` anywhere in
// the process would switch the ceiling off for the only tool it exists to bound.
const BUDGET_EXEMPT_TOOLS: readonly string[] = Object.freeze(['kb.read'])

function isBudgetExempt(tool: string): boolean {
  return BUDGET_EXEMPT_TOOLS.includes(tool)
}

// **The axis filter** (human ruling 2026-08-04). A server called `knowledge` exposes the knowledge
// axes and the prompt face, and nothing else. `gateway.list()` also holds the four bounded-write
// relays (erpnext.relay.create/advance, erpnext.thread.post, gitlab.mr.comment), each with the
// permissive `{properties:{}}` fallback schema: a model handed an unintrospectable write tool starts
// guessing its arguments. Governance never depended on this — the white-list and the audit live
// inside `invoke` either way — but the ruling removes the path entirely.
//
// Filtering is by AXIS, not by a hardcoded list of tool names: a fourth docs tool or a second
// erpnext read then lands on the right side of the line without anyone remembering to edit a list.
// `prompt` is in by the follow-up ruling — DESIGN-0023 names `prompt.read` the gateway face "for
// out-of-stack callers and agents over MCP", it is `kind:'read'` with no authRef, and it carries a
// real schema in mcp-tool-schemas.ts precisely so admitting it does not smuggle the fallback back in.
//
// One source of truth: this is the only filter. The controller does not add a second one, because
// two places deciding what the server exposes is two answers waiting to differ.
//
// **Frozen at runtime, for the reason spelled out for MCP_PRINCIPAL twenty lines above and then not
// applied here.** `ReadonlySet` is a compile-time claim only: `(MCP_TOOL_AXES as Set<string>)
// .add('erpnext')` was measured succeeding, after which the four bounded-write relays are both
// listed AND callable — the `tools/list` filter and the `tools/call` refusal read this same object,
// so one mutation anywhere in the process opens both at once. A frozen ARRAY rather than a frozen
// Set because `Object.freeze` does not reach a Set's internal data: a frozen Set still accepts
// `.add()`, whereas a frozen array rejects `push` and index assignment in strict mode (which every
// ES module is). Membership over three elements is not a place that needs a hash lookup.
export const MCP_TOOL_AXES: readonly ToolAxis[] = Object.freeze<ToolAxis[]>([
  'kb',
  'docs',
  'prompt',
])

export function isExposedAxis(axis: ToolAxis): boolean {
  return MCP_TOOL_AXES.includes(axis)
}

function exposed(gateway: ToolGatewayService): ToolDescriptor[] {
  return gateway.list().filter((tool) => isExposedAxis(tool.axis))
}

// The MCP server is **thin** (design §2): protocol handshake, tool registration, content-block
// conversion, identity resolution. That is the whole job — everything below it is an ordinary
// function call, and MCP-ifying the stack changes not one line of the retrieval code.
//
// Every `tools/call` goes through `ToolGatewayService.invoke`, so an MCP client shares the one
// governance envelope and the one audit trail with the REST clients. MCP is a second *transport*,
// never a second door around the gateway.
//
// The handlers are registered raw on `McpServer.server` on purpose: `McpServer.registerTool` wants
// zod schemas, while the raw handlers take plain JSON Schema, matching how tools are already
// declared in `core/kb/answer/kb-agent-tools.ts`. The low-level `Server` class itself is deprecated
// in favour of `McpServer`, which still exposes it as `.server`.
//
// Who the server being built is serving, and — for an agent — what its calls are charged against.
//
// The registry's `McpSessionOwner` is the same fact as it is STORED against a session; this is that
// fact as the server RUNS on it, which is why it carries the two things a stored owner has no
// business holding: the editor's late-assigned session id, and the process-wide ledger.
//
// `sessionId` is how the transport tells this layer which client is calling (requirement C). It is
// a FUNCTION, not a value: the Streamable HTTP transport only assigns its session id while handling
// `initialize`, which happens after the server has been built and connected — reading it once here
// would capture `undefined` forever.
//
// An agent needs no such function. Its attempt id is known when the session is OPENED and never
// changes afterwards — which is the whole point: the id a session is charged under is the one it was
// opened with, never the one a later request's `?attempt=` happens to present (see
// `McpSessionRegistry.get`). A value here rather than a getter is that guarantee in the type.
export type McpServerOwner =
  | { kind: 'editor'; sessionId?: () => string | undefined }
  | { kind: 'agent'; attemptId: string; ledger: AttemptLedger }

export function buildMcpServer(
  gateway: ToolGatewayService,
  injectedPrincipal: Identity = MCP_PRINCIPAL,
  ownerArg?: McpServerOwner,
): McpServer {
  const owner: McpServerOwner = ownerArg ?? { kind: 'editor' }
  // Everything over this lane is an agent acting for a person (WP-41.40 D3): marked here, so even a
  // person's own token injected later (WP-41.19) cannot make a request that passes an approval route.
  const principal = asAgent(injectedPrincipal)
  const door = new McpServer(MCP_SERVER_INFO, { capabilities: { tools: {}, resources: {} } })
  const server = door.server

  // The audit correlation id for everything this session does. Two MCP clients used to be
  // indistinguishable in the audit trail — same principal, no runId — so "who ran this search"
  // could not be answered while a harness Pod and a developer's editor were both connected. The
  // `mcp:` prefix keeps the namespace honest: those ids are sessions, not agent runs.
  //
  // On the attempt route they finally are: `attempt:<id>` correlates the audit trail by the unit of
  // work that ran the search, so the same id answers "what did this attempt spend" in the ledger and
  // "what did this attempt read" in the audit table. Two sessions of one attempt share it, which is
  // right — a resumed session is the same attempt still working.
  const runId = (): string | undefined => {
    if (owner.kind === 'agent') return `attempt:${owner.attemptId}`
    const id = owner.sessionId?.()
    return id ? `mcp:${id}` : undefined
  }

  // Which front end this server serves, in the gateway's own vocabulary. Fixed HERE, at build time,
  // from the owner the session was OPENED under, for the same reason `runId` above is fixed here:
  // the stored owner is the only trustworthy copy of that fact, and both MCP routes are
  // unauthenticated, so anything re-read per request is whatever the request of the moment claims.
  //
  // A value rather than a getter. Unlike the editor's session id, the kind is known before the
  // handshake and never changes afterwards, which is the same guarantee `McpServerOwner` states in
  // the type for `attemptId`.
  const callerKind: CallContext['callerKind'] = owner.kind === 'agent' ? 'agent' : 'editor'

  // The white-list is the gateway's, minus the non-knowledge axes: whatever `list()` hides (disabled
  // tools) is unreachable over MCP too, without this file knowing which tools exist.
  // The Pod lane holds no credential, so the tools that need a person are neither listed nor
  // callable there (WP-41.19 D2). Server-side: a Pod's client config is not the boundary.
  const podLane = owner.kind === 'agent'

  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: exposed(gateway)
      .filter((tool) => !(podLane && PERSON_ONLY_TOOLS.includes(tool.name)))
      .map((tool) => ({
        name: tool.name,
        description: descriptionFor(tool.axis, tool.title),
        inputSchema: inputSchemaFor(tool.name),
      })),
  }))

  // `docs://sources` is mounted as a **resource**, not a tool (design §4): it is the startup
  // inventory, so a client should not have to call something to learn which sources exist. The hard
  // token budget lives in the docs service; blowing it throws, which surfaces here as a visible
  // failed `resources/read` rather than a quietly truncated list.
  //
  // Advertised only when the backing tool is actually registered. `resources/list` is the first
  // thing a client reads, before it calls anything — promising documentation that no tool can fetch
  // sends the failure downstream to a `resources/read`, where "the docs axis is not configured"
  // arrives looking like "the docs are broken".
  server.setRequestHandler(ListResourcesRequestSchema, () => ({
    resources: gateway.list().every((tool) => tool.name !== DOCS_SOURCES_TOOL)
      ? []
      : [
          {
            uri: DOCS_SOURCES_URI,
            name: 'Documentation sources',
            description: descriptionFor(
              'docs',
              'The index-routed documentation sources and their index bodies. Route with docs.route, ' +
                'then read a pointer with docs.read.',
            ),
            mimeType: 'application/json',
          },
        ],
  }))

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    if (request.params.uri !== DOCS_SOURCES_URI) {
      throw new Error(`unknown resource ${request.params.uri}`)
    }
    // Fetched through the same front door, so reading the inventory is governed and audited on equal
    // terms with a tools/call. A failure propagates as a JSON-RPC error: `resources/read` has no
    // isError channel, so a swallowed one would arrive as an ordinary body.
    //
    // The body is `DocsSourcesResult`, never a bare array — that shape is what keeps this handler
    // honest. An unconfigured axis serialises as `{"sources":[],"degraded":[{"source":"*",...}]}`,
    // so the one surface a client reads at startup can no longer say "there are no sources" when it
    // means "nobody configured any" (design §6.1's worst failure mode). Enforced in DocsService,
    // because this handler must not be the place that decides what an empty answer means.
    const result = await gateway.invoke({
      identity: principal,
      tool: DOCS_SOURCES_TOOL,
      input: {},
      runId: runId(),
      callerKind,
    })
    return {
      contents: [
        { uri: DOCS_SOURCES_URI, mimeType: 'application/json', text: JSON.stringify(result.data) },
      ],
    }
  })

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params
    const input = (args ?? {}) as Record<string, unknown>

    // Hiding a tool from `tools/list` is not blocking it — `tools/call` takes a name, and a client
    // that learned one anywhere else would still reach the write. A tool the gateway does NOT list
    // is deliberately not short-circuited here: "tool not available" and its `denied` audit record
    // belong to the gateway, and answering on its behalf would delete that record.
    const descriptor = gateway.list().find((tool) => tool.name === name)
    if (descriptor && !isExposedAxis(descriptor.axis)) {
      return {
        isError: true,
        content: [
          {
            type: 'text' as const,
            text:
              `${name} is not exposed over MCP: this server serves the knowledge axes ` +
              `(${MCP_TOOL_AXES.join(', ')}) only. Use the REST gateway for the ${descriptor.axis} axis.`,
          },
        ],
      }
    }

    if (podLane && PERSON_ONLY_TOOLS.includes(name)) {
      return {
        isError: true,
        content: [
          {
            type: 'text' as const,
            text: `${name} is not available to a pipeline attempt: it needs a signed-in person.`,
          },
        ],
      }
    }

    // Refuse a malformed call rather than let it become an empty answer downstream (requirement F).
    const problems = validateToolInput(name, input)
    if (problems.length > 0) {
      return {
        isError: true,
        content: [{ type: 'text' as const, text: problems.join('; ') }],
      }
    }

    // **The refusal half of the budget, and it is checked BEFORE the call while the charge below
    // lands AFTER it.** The two cannot be one line: only the result says whether a rerank was
    // actually spent, and only a check beforehand can refuse without running the search first.
    //
    // So the call that crosses the hard line still runs and is still answered — what it does is ARM
    // this gate for the calls after it. That is the price of not charging cache hits: an entry in the
    // ledger for a call that cost nothing makes the total mean less rather than more.
    //
    // **The overshoot is one call PER CONCURRENT CALL, not one per attempt.** Nothing here serialises
    // `tools/call`: the gate reads before `await gateway.invoke` and the charge writes after it, so a
    // client that pipelines N searches has all N past the gate before any of them has been charged.
    // Ruled to stand (fix round 1): a client that wants an unspent budget can simply present a fresh
    // `?attempt=` — an attempt id is a label, not a credential — so pipelining buys nothing that was
    // not already available, and provisional-charge-then-reconcile costs more than it protects.
    //
    // Not a latch. `verdict` reads a rolling hour, so when the window clears the refusal lifts by
    // itself; nothing has to remember to reset it, and an attempt is never permanently sealed by a
    // burst it has since paid off in wall-clock time.
    //
    // Every tool is refused except the ones in BUDGET_EXEMPT_TOOLS. An attempt 3× past a retrieval
    // budget is looping, and this is the one place that can see it — leaving the cheap tools open
    // would keep the loop fed while asserting the budget was enforced. `resources/read` is outside
    // the gate for the same reason the exemption list exists: `docs://sources` runs no rerank, so
    // serving it costs nothing the budget is there to protect.
    if (
      owner.kind === 'agent' &&
      !isBudgetExempt(name) &&
      owner.ledger.verdict(owner.attemptId) === 'over-hard'
    ) {
      throw new Error(
        `Attempt ${owner.attemptId} is past its retrieval budget; refusing further knowledge ` +
          'calls until the rolling hour clears',
      )
    }

    let result: ToolResult
    try {
      result = await gateway.invoke({
        identity: principal,
        tool: name,
        input,
        runId: runId(),
        callerKind,
      })
    } catch (err) {
      // A failure has to arrive as a **visible** failure. An unattended harness that cannot
      // distinguish "found nothing" from "could not look" carries on editing code with the false
      // confidence of having checked (design §6.1) — so never an empty result, never a swallowed
      // error: `isError` plus the message the gateway gave us.
      return {
        isError: true,
        content: [{ type: 'text' as const, text: `${name} failed: ${messageOf(err)}` }],
      }
    }

    // Charged after the call, not before: only the result says whether a rerank was spent, and a
    // budget that also counted cache hits would be a budget over calls that cost nothing. A call that
    // FAILED is not charged either — it never reaches this line — which is the same rule read from
    // the other side: `reranked` reports expenditure, and there is no expenditure to report when
    // there is no result.
    if (owner.kind === 'agent' && spentARerank(result)) {
      const charge = owner.ledger.charge(owner.attemptId)
      if (charge === 'over-hard') {
        // The call that crossed the line has already been served; this is the line arming the gate
        // above, and it says so, because an operator reading "refused" against a request that
        // succeeded would be looking for a bug that is not there.
        logger.warn(
          `Attempt ${owner.attemptId} has passed its hard retrieval ceiling — this search was ` +
            'served, further knowledge calls are refused until the rolling hour clears',
        )
      } else if (charge === 'over-soft') {
        logger.warn(
          `Attempt ${owner.attemptId} is over its retrieval budget and still being served — ` +
            'raise MCP_RERANK_BUDGET_PER_ATTEMPT or find what is looping',
        )
      }
    }
    return { content: [{ type: 'text' as const, text: JSON.stringify(result.data) }] }
  })

  return door
}

// `reranked` is the only field this file reads off a tool's data, and it reads it defensively: the
// gateway's `ToolResult` types `data` as `unknown`, and a tool that is not `kb.search` has no such
// field at all. Anything that is not literally `true` spent no rerank — including `undefined` from
// the tools that never had the field, which is why this is an identity check rather than a truthiness
// one.
function spentARerank(result: ToolResult): boolean {
  const data = result.data
  return (
    typeof data === 'object' && data !== null && (data as { reranked?: unknown }).reranked === true
  )
}

// `(err as Error).message` is a cast, not a check. Anything can be thrown — a string, a rejected
// plain object, a value from a library that never subclassed Error — and each of those produced the
// literal text "undefined", i.e. the failure arriving EMPTY at the one place design §6.1 says it
// must not.
//
// REVIEW FIX: the version that comment described still emitted, at a real client, exactly the text
// it forbids. Measured through `tools/call`, before this rewrite:
//
//   throw undefined     -> "kb.search failed: undefined"   (reachable: `Promise.reject()`)
//   throw null          -> "kb.search failed: null"
//   new Error('')       -> "kb.search failed: {}"
//   throw ''            -> "kb.search failed: \"\""
//   throw '   '         -> "kb.search failed:    "
//   throw 7n            -> "kb.search failed: an error with no readable message"
//
// `JSON.stringify(undefined)` is `undefined`, and `?? String(err)` then spelled it out; an Error with
// an empty message never reached the string branch and serialised to `{}`; a bigint threw inside
// `stringify` and lost a perfectly readable "7". The helper is now **total** by construction: every
// path ends at `check()`, which is the single place that decides what "readable" means, so no future
// branch can quietly re-open the hole.

// Deliberately not exported: the tests assert the sentence a CLIENT reads, so importing the constant
// would make them pass on whatever text this became.
const NO_MESSAGE = 'an error with no readable message'

function messageOf(err: unknown): string {
  return check(describe(err))
}

// The last word, and deliberately not spread across the branches above: a candidate is readable only
// if it says something. Blank text, and the two words JavaScript prints when it has nothing to say,
// are the shapes that arrive at a harness as a failure with no cause.
function check(candidate: string | undefined): string {
  const text = candidate?.trim() ?? ''
  return text === '' || text === 'undefined' || text === 'null' || text === '{}' ? NO_MESSAGE : text
}

function describe(err: unknown): string | undefined {
  if (err instanceof Error) {
    // `new Error('')` is a real shape — a rethrow that lost its text, an SDK error built from an
    // empty body — and the class name is still information the caller can act on.
    return err.message.trim() === '' ? `${err.name || 'Error'} thrown with no message` : err.message
  }
  if (typeof err === 'string') return err
  try {
    // Objects go through JSON (`{code: 502}` is worth reading, `[object Object]` is not); everything
    // else — bigint, symbol, number, boolean, function — has a defined `String()` and no useful JSON.
    return typeof err === 'object' && err !== null ? JSON.stringify(err) : String(err)
  } catch {
    // A getter that throws, a circular structure, a `toString` that throws: still not allowed to be
    // silence. `check` turns it into the sentence.
    return undefined
  }
}
