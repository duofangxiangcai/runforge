import { randomUUID } from 'node:crypto'
import { Injectable, Logger, Optional, OnModuleDestroy } from '@nestjs/common'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { AttemptLedger } from './attempt-ledger'
import { buildMcpServer, type McpServerOwner } from './mcp-server.factory'
import { McpAccessPolicy, resolveMcpAccessPolicy, sdkRebindingOptions } from './mcp-access'
import {
  parseAgentSessions,
  parseEditorSessions,
  parseRerankBudgetPerAttempt,
  parseRerankHardMultiple,
} from './mcp.config'
import { ToolGatewayService } from '../tool-gateway.service'
import type { Identity } from '../../core/governance/identity'
import { errorMessage } from '../../core/util/error-message'

// The historical single ceiling, kept as a documented reference point: `MAX_MCP_SESSIONS` is the
// total the two pools below (`mcp.config.ts`'s `DEFAULT_AGENT_SESSIONS` + `DEFAULT_EDITOR_SESSIONS`)
// are sized to add up to. It is no longer read by the constructor — the split replaced it — but it
// stays exported because it is still the number that explains "why 64".
/** @public test-support: imported by mcp-access.spec.ts, mcp-session.registry.spec.ts */
export const MAX_MCP_SESSIONS = 64

// Who this session belongs to. The editor route has only a session id; the attempt route has an
// attempt, which is what makes per-attempt accounting possible at all.
export type McpSessionOwner = { kind: 'editor' } | { kind: 'agent'; attemptId: string }

// A registered session: the transport, and the owner it was OPENED under.
//
// The owner is stored rather than re-read per request because it is the only trustworthy copy of it.
// `?attempt=` is client-supplied text on an endpoint that is unauthenticated by the §6 ruling, so a
// session opened as attempt 5 and driven as attempt 999 would otherwise be charged, and audited,
// under whichever id the query string of the moment happened to say. What a session belongs to is
// decided once, at `open()`, and every later request is measured against that.
// `person` is the signed-in developer the session was opened for (WP-41.19), fixed at `open()` like
// the owner: a later request presenting another token, or none, is not served.
type McpSession = {
  transport: StreamableHTTPServerTransport
  owner: McpSessionOwner
  person?: string
}

// One pool: the map a kind of session lives in, plus the ceiling that bounds it.
type SessionPool = { map: Map<string, McpSession>; max: number }

// The two pool caps, named rather than two adjacent positional numbers. Fix round 1 (review):
// `poolFor` mapping agent → `maxAgentSessions` and editor → `maxEditorSessions` is silently
// transposable when both are bare `number` constructor parameters next to each other — nothing in a
// call site or a type checker distinguishes "cap for agents" from "cap for editors" at that point,
// and every construction site in the test suite happened to pass symmetric values, so a transposition
// would have shipped with every test green. Same hazard `sweep.service.ts`'s constructor comment
// warns about for a different pair of arguments: a positional slot only ever means "the thing at this
// position", and inserting or reordering nearby parameters is how a test double ends up passing the
// wrong value under the right name. A record with named fields makes the mapping in `poolFor` a
// dictionary lookup by name, not by position — swapping the two `return` branches below would then
// have to swap the field NAMES too, which reads wrong at the call site.
export type SessionPoolCaps = { maxAgentSessions: number; maxEditorSessions: number }

// The pools are the only bound on how many (Server, transport) pairs a process holds, so a total
// above the figure the system was sized for is said out loud once at boot. A warning, not a clamp:
// an operator may raise the pools on purpose, but a stray digit (`MCP_AGENT_SESSIONS=480`) should not
// authorise ten times the sessions in silence.
function defaultSessionPoolCaps(): SessionPoolCaps {
  const caps = {
    maxAgentSessions: parseAgentSessions(process.env.MCP_AGENT_SESSIONS),
    maxEditorSessions: parseEditorSessions(process.env.MCP_EDITOR_SESSIONS),
  }
  const total = caps.maxAgentSessions + caps.maxEditorSessions
  if (total > MAX_MCP_SESSIONS) {
    new Logger(McpSessionRegistry.name).warn(
      `MCP session pools total ${total} (agent ${caps.maxAgentSessions} + editor ` +
        `${caps.maxEditorSessions}), above the ${MAX_MCP_SESSIONS} the gateway was sized for. ` +
        'Check MCP_AGENT_SESSIONS / MCP_EDITOR_SESSIONS.',
    )
  }
  return caps
}

// ONE ledger for the process, held by a provider Nest instantiates once. Not one per session: a
// per-session ledger is a per-session budget again, and an agent that loops opens sessions — so the
// budget it was supposed to hit would reset underneath it every time. The ledger is keyed by attempt
// precisely so that resuming, reconnecting or opening a second session changes nothing about what an
// attempt has already spent.
function defaultAttemptLedger(): AttemptLedger {
  return new AttemptLedger(
    parseRerankBudgetPerAttempt(process.env.MCP_RERANK_BUDGET_PER_ATTEMPT),
    parseRerankHardMultiple(process.env.MCP_RERANK_HARD_MULTIPLE),
  )
}

// The Streamable HTTP session registry.
//
// **Why stateful and not stateless** (2026-08-04 spike, measured): the low-level `Server` keeps its
// initialize handshake state on the instance. The stateless shape — a fresh `Server` per request —
// puts the second request (`tools/list`) on an instance that has never seen `initialize`, and it
// 500s; sharing one stateless transport 500s too. So: one (Server, transport) pair per session,
// reused by `mcp-session-id`.
//
// **Why two pools, not one.** A single shared LRU pool of 64 let a burst of agent sessions evict a
// developer's editor session mid-use — the developer saw a dead connection with no explanation, and
// nothing in the eviction path knew or cared which client it was starving. Splitting into an editor
// pool and an agent pool, each with its own cap and its own LRU order, means a burst on one side can
// only ever evict its own kind.
@Injectable()
export class McpSessionRegistry implements OnModuleDestroy {
  private readonly logger = new Logger(McpSessionRegistry.name)
  // Insertion-ordered by construction, and `get()` below re-inserts on every touch, so the head of
  // each map's iteration order is the LEAST RECENTLY USED session of THAT pool — which is what makes
  // `keys().next()` an LRU victim rather than merely the oldest-created one, scoped per pool.
  private readonly editorTransports = new Map<string, McpSession>()
  private readonly agentTransports = new Map<string, McpSession>()

  constructor(
    private readonly gateway: ToolGatewayService,
    // `@Optional()` is load-bearing on both, for the reason the original's comment gave: Nest reads
    // `design:paramtypes` and would try to resolve `Object` — what an interface (and, the same way, a
    // plain object type) erases to — as an injection token, so without it this provider fails to
    // instantiate at application boot. Optional makes Nest pass `undefined`, which is what lets the
    // default apply.
    @Optional() private readonly sessionCaps: SessionPoolCaps = defaultSessionPoolCaps(),
    @Optional() private readonly access: McpAccessPolicy = resolveMcpAccessPolicy(),
    // Same `@Optional()` reasoning as the two above, plus one of its own: the default is what makes
    // "one ledger for the process" true without a module binding — this registry is a singleton
    // provider, so the ledger it builds here is the only one that exists. A test injects its own.
    @Optional() private readonly ledger: AttemptLedger = defaultAttemptLedger(),
  ) {}

  // Which pool a kind of session lives in. Named rather than inlined so every site — eviction,
  // lookup, opening — asks the question in one place: an eviction or a lookup that consulted the
  // wrong map would either starve the other client's pool or serve a session on a route it was never
  // opened on (the cross-route confusion this task closes — see `get()` below).
  private poolFor(kind: McpSessionOwner['kind']): SessionPool {
    return kind === 'agent'
      ? { map: this.agentTransports, max: this.sessionCaps.maxAgentSessions }
      : { map: this.editorTransports, max: this.sessionCaps.maxEditorSessions }
  }

  // The total across both pools, unchanged in meaning from the single-pool registry, so no existing
  // assertion on it moves.
  get size(): number {
    return this.editorTransports.size + this.agentTransports.size
  }

  // Resume a session. `ownerKind`, when given, restricts the lookup to the pool that kind of session
  // lives in — a session id presented on the wrong route is then simply not found, exactly as if it
  // did not exist, which is the fix for the route-binding gap: today nothing checked that a session
  // id used on `/api/mcp/attempt` was ever opened there, and vice versa. `McpController` passes the
  // owner kind the ROUTE implies (not one read off the request), so a session opened as one kind and
  // replayed on the other route's caller never reaches the pool it actually lives in.
  //
  // The owner is omitted, or given as a bare KIND, or given whole. Omitted searches both pools — the
  // shape every pre-existing direct call (registry tests, and assertions in mcp.controller.spec.ts
  // that check a session exists without going through a route) already relies on, and it stays
  // correct because session ids are SDK-minted UUIDs, unique across both pools. A bare kind is for a
  // caller that only knows which ROUTE it is on.
  //
  // **A whole owner additionally binds the ATTEMPT ID, and that is a second gap, not the same one.**
  // Scoping to the pool stops an editor session from being driven from the attempt route; it does
  // nothing about a session opened as `?attempt=5` being driven as `?attempt=999`, because both live
  // in the agent pool and the lookup finds it either way. The charge — and the `attempt:<id>` runId
  // in the audit trail — would then land on whichever id the query string of the moment said. Since
  // that query parameter is client-supplied on an endpoint that is unauthenticated by design, the id
  // a session is charged under has to be the one it was OPENED with, so a request that disagrees is
  // not served at all: it is answered exactly as an unknown session is, which is the 404 that already
  // exists and tells the client to start a new one.
  //
  // Refused rather than served-and-charged-to-the-stored-id deliberately. Serving it would make the
  // budget correct and the client's own picture of it wrong — the caller believes it is spending
  // attempt 999's budget while attempt 5 is the one paying — and a silent re-label is exactly the
  // kind of accounting nobody can reconstruct afterwards. The 404 also says nothing about which
  // attempt the session really belongs to, which is the only answer worth giving an unauthenticated
  // caller that guessed wrong.
  get(
    sessionId?: string,
    owner?: McpSessionOwner['kind'] | McpSessionOwner,
    person?: string,
  ): StreamableHTTPServerTransport | undefined {
    if (!sessionId) return undefined
    const kind = typeof owner === 'string' ? owner : owner?.kind
    // `null` is an object to `typeof`; guarded so a JS caller passing it searches both pools like an
    // omitted owner does, as the line above already treats it.
    const attemptId =
      owner !== null && typeof owner === 'object' && owner.kind === 'agent'
        ? owner.attemptId
        : undefined
    const pools =
      kind === undefined ? [this.poolFor('editor'), this.poolFor('agent')] : [this.poolFor(kind)]
    for (const { map } of pools) {
      const session = map.get(sessionId)
      if (!session) continue
      if (session.person !== person) return undefined
      // Checked BEFORE the re-insertion below: a request that is about to be refused must not also
      // count as having used the session, or a caller presenting the wrong attempt id could keep
      // someone else's session at the head of the LRU.
      if (attemptId !== undefined && !ownsAttempt(session.owner, attemptId)) return undefined
      // **The re-insertion is the LRU.** Without it insertion order is creation order and eviction is
      // FIFO under an LRU name: at the ceiling a developer's long-lived editor session — the one
      // being used every few seconds — is evicted while newer abandoned ones survive, and the burst
      // of abandoned sessions that caused the pressure never heals. Every request that carries a
      // session id passes through here (McpController.post/get/delete), so "touched" means "used".
      map.delete(sessionId)
      map.set(sessionId, session)
      return session.transport
    }
    return undefined
  }

  // Open a session. The id is minted by the SDK while it handles `initialize`, and registration
  // happens in that callback — so when `open()` returns, the transport is not addressable yet.
  //
  // `owner` defaults to the editor so the pre-existing call site (`McpController.post`) does not have
  // to change. Which pool the session lands in — and, from now on, which route can ever resume it —
  // is decided here, once, from `owner.kind`.
  async open(
    ownerArg?: McpSessionOwner,
    person?: Identity,
  ): Promise<StreamableHTTPServerTransport> {
    const owner: McpSessionOwner = ownerArg ?? { kind: 'editor' }
    const pool = this.poolFor(owner.kind)
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      // A SECOND Host/Origin check, inside the transport, fed from the same policy the route guard
      // in `bootstrap.ts` enforces (see mcp-access.ts for why the SDK is never handed a list it
      // would apply more strictly than the guard). The endpoint is unauthenticated by the §6 ruling,
      // so it gets two independent checks rather than one: the guard is route-scoped middleware and
      // could be missed by anything that constructs a transport without going through `configureApp`.
      ...sdkRebindingOptions(this.access),
      onsessioninitialized: (id) => {
        this.evictLeastRecentlyUsedIfFull(pool)
        pool.map.set(id, { transport, owner, person: person?.username })
      },
    })
    transport.onclose = () => {
      const id = transport.sessionId
      if (id) {
        pool.map.delete(id)
      }
    }
    // The session id is read per call, not captured: it does not exist yet at this line.
    // `runId` on every gateway call is what separates two concurrent clients in the audit trail.
    //
    // An agent session is handed its attempt id and the one process-wide ledger instead, so both the
    // charge and the `attempt:<id>` runId are fixed HERE, at the only moment the id is known to be
    // the one this session was opened as. Nothing downstream can re-read it off a request.
    const serverOwner: McpServerOwner =
      owner.kind === 'agent'
        ? { kind: 'agent', attemptId: owner.attemptId, ledger: this.ledger }
        : { kind: 'editor', sessionId: () => transport.sessionId }
    // A failed connect leaves a transport nothing registered and nothing else holds: the caller
    // never gets it back, so it never reaches `discardIfUnopened`. Closed here before rethrowing.
    try {
      await buildMcpServer(this.gateway, person, serverOwner).connect(transport)
    } catch (error) {
      await transport.close().catch(() => undefined)
      throw error
    }
    return transport
  }

  // Hand back a transport that `open()` produced but that never became a session (REVIEW FIX F4).
  //
  // MEASURED on the fallback configuration — the registry's own Host check active, the route guard
  // absent — five spoofed-Host `initialize` requests built five transport + `Server` pairs before the
  // SDK answered 403 from inside `handleRequest`: **5 built, 0 closed, registry.size 0**. The refusal
  // happens before `onsessioninitialized`, so nothing registers them, `closeAll` cannot see them,
  // neither pool's cap counts them, and each one holds a `Server` with its handler map for as long as
  // the caller keeps a reference.
  //
  // A comment was the other option and was rejected: the layer this leaks in is precisely the layer
  // that exists for the case where `configureApp` was NOT used, i.e. the one nobody is watching, and
  // the fix is a null check. `sessionId` is the SDK's own record of whether the handshake completed —
  // it is assigned before `onsessioninitialized` fires — so "no id" is exactly "was never registered".
  async discardIfUnopened(transport: StreamableHTTPServerTransport): Promise<void> {
    if (transport.sessionId) return
    // Not rethrown, so the caller's response path stays clean, but logged: a failed close here
    // leaves a `Server` alive that no pool, no `closeAll()` and no later sweep can reach.
    await transport.close().catch((error: unknown) => {
      this.logger.warn(`Failed to close an unopened MCP transport: ${errorMessage(error)}`)
    })
  }

  async closeAll(): Promise<void> {
    // `close()` fires `onclose`, which deletes from whichever pool holds it — so iterate copies of
    // both maps and clear both after.
    const open = [...this.editorTransports.values(), ...this.agentTransports.values()]
    this.editorTransports.clear()
    this.agentTransports.clear()
    await Promise.all(open.map((s) => s.transport.close().catch(() => undefined)))
  }

  async onModuleDestroy(): Promise<void> {
    await this.closeAll()
  }

  // Evict rather than refuse. Refusing at capacity would let a pool's worth of abandoned sessions
  // take that route down until the process restarts; evicting costs one live client of that SAME
  // kind a session, and the Streamable HTTP spec already tells it what to do about that — a request
  // carrying an unknown session id is answered 404, on which a client MUST start a new session (see
  // McpController). Scoped to `pool` is the whole point of the split: an agent burst evicts agent
  // sessions and reaches no editor session at all.
  //
  // No idle-TTL sweep, deliberately. The reason one looked necessary was that a burst of abandoned
  // sessions would evict live ones and never self-heal — but that was a property of the FIFO order,
  // not of the ceiling: with `get()` re-inserting, an abandoned session is by definition the one
  // nobody has touched, so it sits at the head and is evicted FIRST. What remains without a sweep is
  // bounded memory (at most `pool.max` idle Server/transport pairs held during a quiet period), not
  // an availability failure, and a timer would add a process-lifetime interval to unwind on shutdown.
  // Revisit if a session ever holds something more expensive than itself.
  //
  // **What the ceiling does NOT survive, recorded rather than fixed:** a client that can reach the
  // port at all — the endpoint is unauthenticated (§6), and the Host allow-list stops browsers, not
  // `curl` (see McpController) — evicts every live session OF ITS OWN KIND by sending `pool.max`
  // initialize requests against the matching route. Under LRU its own sessions are the most recently
  // touched, so the victims are exactly the real clients of that pool. An idle-TTL sweep does not
  // help: the attacker's sessions are never idle. The fix is identity (§11 first risk), not a bigger
  // number or a timer, and until identity exists this is a denial of service available to anyone
  // already inside the network boundary — now bounded to the one pool the attacker can reach, rather
  // than the whole registry.
  private evictLeastRecentlyUsedIfFull(pool: SessionPool): void {
    while (pool.map.size >= pool.max) {
      const lru = pool.map.keys().next()
      if (lru.done) return
      const victim = pool.map.get(lru.value)?.transport
      pool.map.delete(lru.value)
      this.logger.warn(
        `MCP session pool ceiling of ${pool.max} reached — evicting the least recently used ` +
          `session. A client whose session was evicted is answered 404 and must re-initialize.`,
      )
      void victim?.close().catch(() => undefined)
    }
  }
}

// Whether a stored owner is the attempt a request claims to be. An editor session never is: it was
// opened with no attempt at all, so there is nothing it could match — and the pool scoping in `get`
// means this branch is only ever reached by a caller already on the agent route.
//
// Compared as the exact string the session was opened with. No trimming and no case folding: the
// controller already refuses a blank or multi-valued `?attempt=`, and two ids that differ by a space
// are two different ledger keys, so treating them as one here would put the charge somewhere the
// ledger cannot find it.
function ownsAttempt(owner: McpSessionOwner, attemptId: string): boolean {
  return owner.kind === 'agent' && owner.attemptId === attemptId
}
