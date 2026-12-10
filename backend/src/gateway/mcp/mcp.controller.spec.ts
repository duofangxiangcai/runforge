import { INestApplication } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'
import { configureApp } from '../../bootstrap'
import { AttemptLedger } from './attempt-ledger'
import { McpController } from './mcp.controller'
import { McpSessionRegistry } from './mcp-session.registry'
import type { ToolGatewayService } from '../tool-gateway.service'

// A REAL Nest server, wired by the same `configureApp` production uses, driven by a REAL MCP client
// over real HTTP — initialize, notifications/initialized, tools/list, tools/call, DELETE.
//
// The reason it is done this way rather than with fabricated `req`/`res` objects: the 2026-08-04
// spike established that **stateless does not work** (a per-request `Server` has not seen
// `initialize` and 500s; a shared stateless transport 500s too), that the pre-parsed body MUST be
// passed as `handleRequest`'s third argument or the transport reads an already-drained stream, and
// that the session id only exists from the moment the SDK handles `initialize`. Every one of those
// is a property of the transport talking to a real socket. A hand-rolled response double would
// assert our own control flow back to us and notice none of them.
function gatewayStub(calls: unknown[] = []) {
  return {
    list: () => [
      { name: 'kb.search', axis: 'kb', kind: 'read', action: 'kb.search', title: 'Search the KB' },
      {
        name: 'erpnext.relay.create',
        axis: 'erpnext',
        kind: 'write',
        action: 'relay.create',
        title: 'Create a relay ticket',
      },
    ],
    invoke: async (ctx: unknown) => {
      calls.push(ctx)
      // `reranked: true` is the shape a real `kb.search` returns when it spent a rerank, and it is
      // what the attempt route charges on — without it no test here could see the budget wired up at
      // all, which is exactly the gap fix round 1 found (the charge lives in the registry's own
      // `open()`, so nothing short of a real request over this route exercises it).
      return {
        tool: 'kb.search',
        outcome: 'ok',
        data: { hits: [], asOf: '2026-08-04', reranked: true },
      }
    },
  } as unknown as ToolGatewayService
}

interface Harness {
  app: INestApplication
  url: string
  registry: McpSessionRegistry
  calls: unknown[]
  // How many GET notification streams this server has answered so far, and a way to wait for a given
  // number of them. The SDK client opens that stream fire-and-forget, so a test that depends on WHEN
  // it lands needs a signal of its own — see `awaitGetStreams` and its use in the LRU test.
  getStreamsHandled: () => number
  awaitGetStreams: (n: number) => Promise<void>
}

// `listen(0)` takes whatever port is free, so the Host header these tests produce is
// `127.0.0.1:<random>`. The access policy (mcp-access.ts) is exact about ports by default, so the
// suite says which host it will actually be reached on — the `:*` form, which is also what keeps the
// SDK's own host check (whose vocabulary has no wildcard) correctly switched off here.
const savedAllowedHosts = process.env.MCP_ALLOWED_HOSTS
const savedReadsFlag = process.env.MCP_READS_REQUIRE_LOGIN
beforeAll(() => {
  process.env.MCP_ALLOWED_HOSTS = '127.0.0.1:*'
  // These cases drive the editor route without a token; sign-in is covered by mcp-login.spec.ts.
  process.env.MCP_READS_REQUIRE_LOGIN = 'false'
})
afterAll(() => {
  if (savedReadsFlag === undefined) delete process.env.MCP_READS_REQUIRE_LOGIN
  else process.env.MCP_READS_REQUIRE_LOGIN = savedReadsFlag
  if (savedAllowedHosts === undefined) delete process.env.MCP_ALLOWED_HOSTS
  else process.env.MCP_ALLOWED_HOSTS = savedAllowedHosts
})

// Fix round 1 (review): a single `maxSessions` applied to both pools cannot distinguish "the agent
// cap" from "the editor cap" at any call site, which is exactly the shape that let the two pools be
// silently transposable in the registry's own constructor. `maxEditorSessions` defaults to whatever
// `maxAgentSessions` was given, so every pre-existing single-argument caller (`serve(2)`, meaning
// "both pools capped at 2" for tests that only ever drive the editor route) keeps its old cap without
// being touched, while a test that needs asymmetric pools can now ask for them directly.
//
// `ledger` is the fourth constructor argument, and passing one is how a test observes the retrieval
// budget through the REAL wiring rather than through a server it built itself (fix round 1). Omitted,
// the registry builds its own from the environment, exactly as production does.
async function serve(
  maxAgentSessions?: number,
  maxEditorSessions = maxAgentSessions,
  ledger?: AttemptLedger,
): Promise<Harness> {
  const calls: unknown[] = []
  const caps =
    maxAgentSessions === undefined
      ? undefined
      : { maxAgentSessions, maxEditorSessions: maxEditorSessions ?? maxAgentSessions }
  const registry = new McpSessionRegistry(gatewayStub(calls), caps, undefined, ledger)
  const moduleRef = await Test.createTestingModule({
    controllers: [McpController],
    providers: [{ provide: McpSessionRegistry, useValue: registry }],
  }).compile()
  const app = moduleRef.createNestApplication()
  // The production wiring, verbatim — including the global `api` prefix, which is what makes the
  // endpoint `/api/mcp` (Q4 ruling: the MCP transport lives under the existing prefix).
  configureApp(app)

  // Observation only — it counts GET responses and changes nothing about how a request is handled.
  // The count is taken when the server WRITES THE HEAD of the response, not when the request arrives:
  // by then `McpController.resume()` has already run `registry.get()`, so "the count reached N" means
  // "N notification streams have been routed, LRU touch included" rather than "N sockets showed up".
  let getStreamsHandled = 0
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'GET' || !req.url.startsWith('/api/mcp')) {
      next()
      return
    }
    const writeHead = res.writeHead.bind(res)
    res.writeHead = ((...args: Parameters<Response['writeHead']>) => {
      getStreamsHandled += 1
      return writeHead(...args)
    }) as Response['writeHead']
    next()
  })

  await app.listen(0)
  const port = (app.getHttpServer().address() as AddressInfo).port
  return {
    app,
    registry,
    calls,
    url: `http://127.0.0.1:${port}/api/mcp`,
    getStreamsHandled: () => getStreamsHandled,
    awaitGetStreams: (n: number) =>
      waitUntil(
        () => getStreamsHandled >= n,
        `${n} GET notification stream(s) to reach the server`,
      ),
  }
}

// Polls rather than sleeps. A fixed sleep would be the same race with a longer fuse: it would pass on
// an idle machine and fail on a loaded one, which is precisely the failure mode being removed here.
async function waitUntil(done: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

// The literal `initialize` request body, reused by every test below that needs one — including the
// attempt-route tests, so a request that DOES carry a valid handshake is what the 400/blank-id
// guard is measured against, not a request that would have failed for some other reason too.
function initializeBody() {
  return JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'spec-client', version: '0.0.0' },
    },
  })
}

// Opens a session with a raw `initialize` POST and hands back the session id the SDK minted, read
// off the response header — the same handshake `connect()` below drives through the real SDK client,
// but over plain `fetch` so the caller can target ANY url (including the attempt route's query
// string), which `StreamableHTTPClientTransport` does not need to support for what this file uses it
// for elsewhere.
async function openSession(url: string): Promise<string> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: initializeBody(),
  })
  const sessionId = res.headers.get('mcp-session-id')
  if (!sessionId) throw new Error(`initialize did not return a session id (status ${res.status})`)
  return sessionId
}

const closers: (() => Promise<void>)[] = []

async function connect(
  h: Harness,
): Promise<{ client: Client; sessionId: () => string | undefined }> {
  return connectTo(h.url)
}

// The same real SDK client, pointed at the attempt route. The query string rides on every request the
// transport makes — POST, the GET notification stream and the DELETE on close — which is what makes
// this a real client of that route rather than a hand-built request that happens to reach it.
async function connectAttempt(
  h: Harness,
  attemptId: string,
): Promise<{ client: Client; sessionId: () => string | undefined }> {
  return connectTo(`${h.url}/attempt?attempt=${attemptId}`)
}

async function connectTo(url: string): Promise<{
  client: Client
  sessionId: () => string | undefined
}> {
  const transport = new StreamableHTTPClientTransport(new URL(url))
  const client = new Client({ name: 'spec-client', version: '0.0.0' })
  await client.connect(transport)
  closers.push(async () => {
    await client.close()
  })
  return { client, sessionId: () => transport.sessionId }
}

afterEach(async () => {
  while (closers.length > 0) {
    await closers.pop()?.()
  }
})

describe('the MCP endpoint over real HTTP', () => {
  let h: Harness

  beforeAll(async () => {
    h = await serve()
  })

  afterAll(async () => {
    await h.registry.closeAll()
    await h.app.close()
  })

  it('completes a real handshake and registers the session the SDK minted', async () => {
    const before = h.registry.size
    const { sessionId } = await connect(h)
    expect(sessionId()).toBeTruthy()
    expect(h.registry.size).toBe(before + 1)
    expect(h.registry.get(sessionId())).toBeDefined()
  })

  it('serves tools/list and tools/call on the session that follows the handshake', async () => {
    const { client } = await connect(h)
    // The axis filter is the server's, not the controller's: the write relay the stub lists never
    // appears, and this is the transport a real client sees it through.
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['kb.search'])
    const out = await client.callTool({ name: 'kb.search', arguments: { q: 'sepa' } })
    expect(out.isError).toBeFalsy()
    expect((out.content as { text: string }[])[0].text).toContain('asOf')
  })

  // Requirement C, at the far end of the wire: this is the only layer that knows which client is
  // calling, and it is what makes two concurrent MCP clients distinguishable in the audit trail.
  it('stamps the real session id onto the gateway call', async () => {
    const { client, sessionId } = await connect(h)
    await client.callTool({ name: 'kb.search', arguments: { q: 'sepa' } })
    const call = h.calls.at(-1) as { runId?: string }
    expect(call.runId).toBe(`mcp:${sessionId()}`)
  })

  it('gives two concurrent clients different sessions, and the audit trail says so', async () => {
    const a = await connect(h)
    const b = await connect(h)
    expect(a.sessionId()).not.toBe(b.sessionId())
    await a.client.callTool({ name: 'kb.search', arguments: { q: 'a' } })
    await b.client.callTool({ name: 'kb.search', arguments: { q: 'b' } })
    const runIds = (h.calls.slice(-2) as { runId: string }[]).map((c) => c.runId)
    expect(new Set(runIds).size).toBe(2)
    expect(runIds.every((r) => r.startsWith('mcp:'))).toBe(true)
  })

  // Stateless does not work (spike), so a client that skipped the handshake has to be told, not
  // quietly given a fresh session it will then not hold on to.
  it('refuses a non-initialize POST that carries no session at all', async () => {
    const res = await fetch(h.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    expect(res.status).toBe(400)
    expect(JSON.stringify(await res.json())).toMatch(/session/i)
  })

  // 404, not 400, and the difference is load-bearing: the Streamable HTTP spec says a client that
  // receives 404 for a request carrying a session id MUST start a new session with a fresh
  // initialize. A session can genuinely disappear here (DELETE, restart, the ceiling below), so
  // answering 400 would leave a client stuck against an endpoint that is working fine.
  it('answers 404 for a session id it does not know, so the client re-initializes', async () => {
    for (const method of ['POST', 'GET', 'DELETE'] as const) {
      const res = await fetch(h.url, {
        method,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-session-id': 'no-such-session',
        },
        body:
          method === 'POST' ? JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) : undefined,
      })
      expect({ method, status: res.status }).toEqual({ method, status: 404 })
    }
  })

  it('refuses a GET or DELETE that carries no session id', async () => {
    for (const method of ['GET', 'DELETE'] as const) {
      const res = await fetch(h.url, { method, headers: { accept: 'text/event-stream' } })
      expect({ method, status: res.status }).toEqual({ method, status: 400 })
    }
  })

  it('lets a client end its own session, and forgets it', async () => {
    const transport = new StreamableHTTPClientTransport(new URL(h.url))
    const client = new Client({ name: 'spec-client', version: '0.0.0' })
    await client.connect(transport)
    const id = transport.sessionId as string
    expect(h.registry.get(id)).toBeDefined()
    await transport.terminateSession()
    expect(h.registry.get(id)).toBeUndefined()
    await client.close()
  })
})

// UC-HARN-11: the harness's per-attempt route, `/api/mcp/attempt`. It requires an `?attempt=` query
// parameter and otherwise behaves exactly like `/api/mcp` — proven above (real handshake, tools/list,
// tools/call, 404-for-unknown-session, ...), because both routes share `dispatch`/`resume`.
describe('the attempt route (UC-HARN-11)', () => {
  let h: Harness

  beforeAll(async () => {
    h = await serve()
  })

  afterAll(async () => {
    await h.registry.closeAll()
    await h.app.close()
  })

  it('refuses a POST with no attempt id, and starts no session', async () => {
    const before = h.registry.size
    const res = await fetch(`${h.url}/attempt`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: initializeBody(),
    })
    expect(res.status).toBe(400)
    expect(h.registry.size).toBe(before)
  })

  it('refuses a blank attempt id rather than treating it as an id', async () => {
    const before = h.registry.size
    const res = await fetch(`${h.url}/attempt?attempt=`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: initializeBody(),
    })
    expect(res.status).toBe(400)
    expect(h.registry.size).toBe(before)
  })

  it('accepts a POST carrying an attempt id', async () => {
    const before = h.registry.size
    const res = await fetch(`${h.url}/attempt?attempt=77`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: initializeBody(),
    })
    expect(res.status).not.toBe(400)
    expect(h.registry.size).toBe(before + 1)
  })

  it('refuses a GET with no attempt id', async () => {
    const res = await fetch(`${h.url}/attempt`, {
      method: 'GET',
      headers: { accept: 'text/event-stream' },
    })
    expect(res.status).toBe(400)
  })

  it('refuses a DELETE with no attempt id', async () => {
    const res = await fetch(`${h.url}/attempt`, { method: 'DELETE' })
    expect(res.status).toBe(400)
  })

  // Fix round 1: shapes a mere `!== undefined && !== ''` check let through. A repeated `?attempt=`
  // parameter parses to an ARRAY (every Express query parser does this), not the string the check
  // assumed; a whitespace-only value is a non-empty string that is still not a usable id. Driven
  // through real HTTP — the only way these are reachable at all, and why the direct-call snippets a
  // brief might sketch would never have found this.
  //
  // Fix round 2 (N1): the endpoint is unauthenticated, and the id becomes a ledger key, a session
  // owner, and the audit trail's `runId` — an over-long id or one carrying a newline must be refused
  // rather than persisted or logged verbatim (see `isValidAttemptId`).
  const UNUSABLE_ATTEMPT_QUERIES: [string, string][] = [
    ['a repeated parameter', 'attempt=1&attempt=2'],
    ['a whitespace-only value', 'attempt=%20%20'],
    ['an id over the 64-character bound', `attempt=${'a'.repeat(65)}`],
    ['an id containing a newline', 'attempt=1%0A2'],
  ]

  it.each(UNUSABLE_ATTEMPT_QUERIES)(
    'refuses a POST with %s as the attempt id, and starts no session',
    async (_label, qs) => {
      const before = h.registry.size
      const res = await fetch(`${h.url}/attempt?${qs}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: initializeBody(),
      })
      expect(res.status).toBe(400)
      expect(h.registry.size).toBe(before)
    },
  )

  it.each(UNUSABLE_ATTEMPT_QUERIES)(
    'refuses a GET with %s as the attempt id, and starts no session',
    async (_label, qs) => {
      const before = h.registry.size
      const res = await fetch(`${h.url}/attempt?${qs}`, {
        method: 'GET',
        headers: { accept: 'text/event-stream' },
      })
      expect(res.status).toBe(400)
      expect(h.registry.size).toBe(before)
    },
  )

  it.each(UNUSABLE_ATTEMPT_QUERIES)(
    'refuses a DELETE with %s as the attempt id, and starts no session',
    async (_label, qs) => {
      const before = h.registry.size
      const res = await fetch(`${h.url}/attempt?${qs}`, { method: 'DELETE' })
      expect(res.status).toBe(400)
      expect(h.registry.size).toBe(before)
    },
  )
})

// REVIEW FIX, carried from the previous task: the 400 guard above protects session CREATION only —
// it never checked that a session id presented on one route was OPENED on that route. Both
// directions were broken: a session opened on `/api/mcp` (no attempt id required) could be driven
// from `/api/mcp/attempt` with any `?attempt=`, landing traffic on an owner that was never `agent`;
// and a session opened as a given attempt could be driven from plain `/api/mcp`, which a later task's
// per-attempt budget would then never see. Both are closed by the same fix: `McpSessionRegistry.get`
// now takes the owner KIND the calling route implies and looks only in that pool, so a session id
// from the other pool is simply not found — the existing 404 "start a new session" answer, not a new
// error path (see the comment on `McpController.dispatch`).
describe('a session is bound to the route it was opened on (UC-HARN-11)', () => {
  let h: Harness

  beforeAll(async () => {
    h = await serve()
  })

  afterAll(async () => {
    await h.registry.closeAll()
    await h.app.close()
  })

  it('refuses on the attempt route a session id that was opened on the editor route', async () => {
    const sessionId = await openSession(h.url)
    expect(h.registry.get(sessionId)).toBeDefined()

    const res = await fetch(`${h.url}/attempt?attempt=77`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    })
    expect(res.status).toBe(404)
    // Still alive on the route it was actually opened on — this is route BINDING, not eviction.
    expect(h.registry.get(sessionId, 'editor')).toBeDefined()
  })

  it('refuses on the editor route a session id that was opened on the attempt route', async () => {
    const sessionId = await openSession(`${h.url}/attempt?attempt=5`)
    expect(h.registry.get(sessionId)).toBeDefined()

    const res = await fetch(h.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    })
    expect(res.status).toBe(404)
    expect(h.registry.get(sessionId, 'agent')).toBeDefined()
  })
})

// The endpoint is unauthenticated (§6 "fully open for now"), and every session pins a Server plus a transport
// for the life of the process. A crashed editor or a killed Pod never sends DELETE, so without a
// ceiling the map only grows. Eviction rather than refusal is deliberate: refusing at capacity would
// let 64 abandoned sessions take the endpoint down permanently, whereas an evicted client gets the
// 404 above and re-initializes.
describe('the session ceiling', () => {
  let h: Harness

  beforeAll(async () => {
    h = await serve(2)
  })

  afterAll(async () => {
    await h.registry.closeAll()
    await h.app.close()
  })

  it('evicts the oldest session instead of growing without bound', async () => {
    const first = await connect(h)
    const second = await connect(h)
    const firstId = first.sessionId() as string
    expect(h.registry.size).toBe(2)

    // Same fire-and-forget GET barrier as the LRU test below — see its comment for the full
    // explanation. Here it stops `first`'s or `second`'s late notification stream from re-inserting
    // one of them and changing which session `third` evicts.
    await h.awaitGetStreams(2)

    const third = await connect(h)
    expect(h.registry.size).toBe(2)
    expect(h.registry.get(firstId)).toBeUndefined()
    expect(h.registry.get(second.sessionId())).toBeDefined()
    expect(h.registry.get(third.sessionId())).toBeDefined()

    // And the evicted client is told to start over rather than left guessing.
    const res = await fetch(h.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': firstId,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list' }),
    })
    expect(res.status).toBe(404)
  })

  // **LRU, not FIFO.** The distinction only shows up when the oldest session is also the one being
  // used: a developer's editor connects in the morning and is still calling kb.search at 5pm, while
  // a stream of harness attempts opens and abandons sessions all day. Under insertion order that
  // editor is the first thing evicted every time the ceiling is hit; under recency it is the last.
  // The whole test is the middle line — without `get()` re-inserting, `second` survives and `first`
  // is gone, which is exactly what the commit body, the comments and the ledger all claimed was not
  // happening.
  it('evicts the least recently USED session, not the oldest created one', async () => {
    const fresh = await serve(2)
    try {
      const first = await connect(fresh)
      const second = await connect(fresh)
      const firstId = first.sessionId() as string
      const secondId = second.sessionId() as string

      // **The barrier. Do not delete it — the test is meaningless without it.**
      //
      // `client.connect()` resolves BEFORE the session's GET notification stream has reached the
      // server: the SDK fires it off inside `send()` when it sees `notifications/initialized`
      // (`client/streamableHttp.js`: `this._startOrAuthSse({...}).catch(...)` with no `await`, then
      // `return`). That GET goes through `McpController.resume()` → `registry.get()`, and `get()`
      // re-inserts the entry — so the stream arriving IS a legitimate LRU touch, exactly like any
      // other request carrying a session id.
      //
      // Without this wait, the two streams can land in either order relative to the `listTools()`
      // below. If `second`'s lands after it, the order is [first, second] instead of the
      // [second, first] this test believes it established, `third` then evicts `first`, and the
      // assertion fails — intermittently, and far more often on a loaded CI runner than locally
      // (pipelines 6012, 6032, 6042). The test would be asserting an order it never established.
      //
      // So: let both streams land, THEN touch `first`. From here the ordering is the test's own.
      await fresh.awaitGetStreams(2)

      // Touch the older session. This is an ordinary request — the same path any live client takes.
      await first.client.listTools()

      const third = await connect(fresh)
      expect(fresh.registry.size).toBe(2)
      expect(fresh.registry.get(firstId)).toBeDefined()
      expect(fresh.registry.get(secondId)).toBeUndefined()
      expect(fresh.registry.get(third.sessionId())).toBeDefined()
    } finally {
      await fresh.registry.closeAll()
      await fresh.app.close()
    }
  })
})

// UC-HARN-11: the session ceiling above is really TWO independent ceilings, one per pool
// (`McpSessionRegistry`'s `editorTransports` / `agentTransports`). A single shared LRU pool of 64 let
// a burst of agent sessions evict a developer's editor session mid-use, and the developer saw a dead
// connection with no explanation. `serve(n)` gives both pools the same cap `n` (see its own comment),
// which is enough for the first two tests below; the third asks for `serve(agentCap, editorCap)`
// deliberately different, because a symmetric cap cannot tell "the two pools are separate" apart from
// "the two pools' caps are swapped" — see the fix-round comment on `SessionPoolCaps`.
describe('the two session pools (UC-HARN-11)', () => {
  it('does not let a burst of agent sessions evict an editor session', async () => {
    const h = await serve(1)
    try {
      const editor = await connect(h)
      const editorId = editor.sessionId() as string
      expect(h.registry.get(editorId, 'editor')).toBeDefined()

      // A burst on the agent side, each one alone enough to hit an agent pool capped at 1.
      await openSession(`${h.url}/attempt?attempt=1`)
      await openSession(`${h.url}/attempt?attempt=2`)
      await openSession(`${h.url}/attempt?attempt=3`)

      // The editor session never entered the agent pool's eviction, so it is untouched.
      expect(h.registry.get(editorId, 'editor')).toBeDefined()
    } finally {
      await h.registry.closeAll()
      await h.app.close()
    }
  })

  it('evicts within the agent pool once its own cap is reached, reaching no editor session', async () => {
    const h = await serve(2)
    try {
      const editor = await connect(h)
      const editorId = editor.sessionId() as string

      // Not touched by `get()` between opens — a lookup re-inserts (the LRU), which would make this
      // very session the most, not least, recently used and defeat the assertion below.
      const firstAgentId = await openSession(`${h.url}/attempt?attempt=1`)
      await openSession(`${h.url}/attempt?attempt=2`)

      // A third agent session pushes the agent pool (cap 2) past its ceiling.
      await openSession(`${h.url}/attempt?attempt=3`)
      expect(h.registry.get(firstAgentId, 'agent')).toBeUndefined()

      // The editor pool has its own cap of 2 and was never touched by the agent burst.
      expect(h.registry.get(editorId, 'editor')).toBeDefined()
    } finally {
      await h.registry.closeAll()
      await h.app.close()
    }
  })

  // Fix round 1 (review): the two tests above use symmetric caps, which cannot fail if `poolFor`'s
  // two branches were transposed — the agent pool and the editor pool would just have traded numbers,
  // and every assertion above would still hold. Asymmetric caps close that gap: agent=1, editor=2.
  // Opening a second agent session must evict the first (its pool's cap is 1), while an editor session
  // opened alongside must survive (its pool's cap is 2, with room to spare). Under transposed caps the
  // agent pool would effectively be capped at 2, the first agent session would NOT be evicted, and
  // this test goes red — which is exactly the property the two tests above cannot observe.
  it("evicts on its own pool's cap, not the other pool's, when the two caps differ", async () => {
    const h = await serve(1, 2)
    try {
      const editor = await connect(h)
      const editorId = editor.sessionId() as string

      const firstAgentId = await openSession(`${h.url}/attempt?attempt=1`)
      await openSession(`${h.url}/attempt?attempt=2`)

      expect(h.registry.get(firstAgentId, 'agent')).toBeUndefined()
      expect(h.registry.get(editorId, 'editor')).toBeDefined()
    } finally {
      await h.registry.closeAll()
      await h.app.close()
    }
  })
})

// The three `closeAll` survivors the review found (MS2 / MS2b / MS2c), against REAL transports on
// real sessions. The old spec asserted only `size === 0` afterwards, which the brief's
// fire-and-forget sketch satisfies just as well — so the fix this task claims to have made was
// pinned by nothing.
describe('closeAll, on shutdown', () => {
  it('does not return until every transport has actually finished closing', async () => {
    const h = await serve()
    try {
      const { sessionId } = await connect(h)
      const transport = h.registry.get(sessionId()) as { close: () => Promise<void> }
      const original = transport.close.bind(transport)
      let finished = false
      transport.close = async () => {
        await new Promise((r) => setTimeout(r, 20))
        finished = true
        await original()
      }
      // `onModuleDestroy`, not `closeAll`: the call site is the thing Nest actually invokes, and an
      // `onModuleDestroy` that forgets to await is the same bug one level up.
      await h.registry.onModuleDestroy()
      // Fire-and-forget (`void t.close()`, or `Promise.all` without the await) returns here with the
      // SSE stream still open and the process free to exit underneath it.
      expect(finished).toBe(true)
      expect(h.registry.size).toBe(0)
    } finally {
      await h.app.close()
    }
  })

  it('survives a transport whose close rejects instead of taking the shutdown down with it', async () => {
    const h = await serve()
    try {
      const a = await connect(h)
      const b = await connect(h)
      const bad = h.registry.get(a.sessionId()) as { close: () => Promise<void> }
      const badReal = bad.close.bind(bad)
      bad.close = () => Promise.reject(new Error('socket already gone'))
      const good = h.registry.get(b.sessionId()) as { close: () => Promise<void> }
      let closedTheOther = false
      const goodReal = good.close.bind(good)
      good.close = async () => {
        closedTheOther = true
        await goodReal()
      }
      // Without the `.catch`, `Promise.all` rejects: `onModuleDestroy` throws on shutdown, and on
      // Node's default `--unhandled-rejections=throw` that is a crash on the way out. The other
      // transport must still have been closed — `Promise.all` starts them all before it settles, so
      // this asserts the rejection was tolerated rather than that it arrived last.
      await expect(h.registry.onModuleDestroy()).resolves.toBeUndefined()
      expect(closedTheOther).toBe(true)
      expect(h.registry.size).toBe(0)
      // The refused transport is still holding its stream open; nothing else will close it, and
      // `app.close()` below would wait for it forever.
      await badReal()
    } finally {
      await h.app.close()
    }
  })

  // MS2d. The two above observe the loop through ONE transport each — the first test has a single
  // session, and the second only notices a second one because the FIRST one rejected. So both are
  // still green when `closeAll` closes some transports and skips others, and the registry's own
  // spec is blinder still: nothing there ever registers a session, so `closeAll` iterates an empty
  // map and `size === 0` is true before it is called. MEASURED with those three tests and nothing
  // else: `[...open].reverse()` left 131/131 green across src/gateway/mcp.
  //
  // What `closeAll` owes the process is one `close()` per REGISTERED transport — this runs on
  // shutdown, and a transport that is never closed is a leaked connection holding an SSE stream
  // open. So: three real sessions, each with its own identity, and the recorded close order is
  // compared against the order the registry holds them in (`get()` re-inserts, so touching them in
  // turn leaves the map in exactly the order they were connected). Pinning the ORDER and not just
  // the set is what makes "closed a different one" visible; pinning the IDS and not just the count
  // is what makes "closed the same one three times" visible.
  it('closes every registered transport exactly once, not just the first', async () => {
    const h = await serve()
    try {
      const ids: string[] = []
      const closed: string[] = []
      for (let i = 0; i < 3; i++) {
        const { sessionId } = await connect(h)
        const id = sessionId() as string
        ids.push(id)
        const transport = h.registry.get(id) as { close: () => Promise<void> }
        const real = transport.close.bind(transport)
        transport.close = async () => {
          closed.push(id)
          await real()
        }
      }
      expect(new Set(ids).size).toBe(3)
      expect(h.registry.size).toBe(3)

      await h.registry.onModuleDestroy()

      expect(closed).toEqual(ids)
      expect(h.registry.size).toBe(0)
    } finally {
      await h.app.close()
    }
  })
})

// The second half of the same binding, and a DIFFERENT gap from the one above. Scoping the lookup to
// the pool stops an editor session from being driven from the attempt route; it does nothing about a
// session opened as `?attempt=5` being driven as `?attempt=999`, because both live in the agent pool
// and the id is found either way. The budget would then be charged, and the audit trail stamped
// `attempt:999`, on a session that belongs to attempt 5 — and `?attempt=` is client-supplied text on
// an endpoint that is unauthenticated by the §6 ruling, so nothing about the request makes that claim
// worth believing.
//
// The rule is therefore: the id a session is CHARGED under is the one it was OPENED with, never the
// one presented per request, and a request that disagrees is refused rather than quietly re-labelled.
// Refusing (rather than serving it and charging the stored id) keeps the client's own picture of its
// spend and ours from diverging — a caller that believes it is spending attempt 999's budget while
// attempt 5 pays is an accounting nobody can reconstruct afterwards. The answer is the existing 404,
// which is also the only thing worth telling an unauthenticated caller that guessed wrong: it says
// nothing about which attempt the session really belongs to.
describe('a session is bound to the attempt it was opened as (UC-HARN-11)', () => {
  let h: Harness

  beforeAll(async () => {
    h = await serve()
  })

  afterAll(async () => {
    await h.registry.closeAll()
    await h.app.close()
  })

  // POST is the verb that spends: every `tools/call` arrives on it, so this is where a wrong attempt
  // id would land on the ledger.
  it('refuses a POST whose ?attempt= is not the id the session was opened as', async () => {
    const sessionId = await openSession(`${h.url}/attempt?attempt=5`)

    const res = await fetch(`${h.url}/attempt?attempt=999`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    })
    expect(res.status).toBe(404)
    // Refused, not evicted: the session is still there for the attempt it does belong to.
    expect(h.registry.get(sessionId, { kind: 'agent', attemptId: '5' })).toBeDefined()
  })

  // The other direction, because a check written as "the request's id must contain the session's" (or
  // any other one-way comparison) passes the case above and fails only this one.
  it('refuses the mismatch in the other direction too', async () => {
    const sessionId = await openSession(`${h.url}/attempt?attempt=999`)

    const res = await fetch(`${h.url}/attempt?attempt=5`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    })
    expect(res.status).toBe(404)
    expect(h.registry.get(sessionId, { kind: 'agent', attemptId: '999' })).toBeDefined()
  })

  // The control. Without it every assertion above is satisfied by a route that refuses EVERY attempt
  // request, which would close the gap by breaking the feature.
  it('serves the session under the id it was opened as', async () => {
    const sessionId = await openSession(`${h.url}/attempt?attempt=5`)

    const res = await fetch(`${h.url}/attempt?attempt=5`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    })
    expect(res.status).toBe(200)
  })

  // DELETE ends a session, so an unbound one would let any caller end an attempt's session by naming
  // its id — a denial of service that needs no session id of its own to be plausible, only a guess at
  // someone else's.
  it('refuses a DELETE that names another attempt, and leaves the session alive', async () => {
    const sessionId = await openSession(`${h.url}/attempt?attempt=5`)

    const res = await fetch(`${h.url}/attempt?attempt=999`, {
      method: 'DELETE',
      headers: { 'mcp-session-id': sessionId },
    })
    expect(res.status).toBe(404)
    expect(h.registry.get(sessionId, { kind: 'agent', attemptId: '5' })).toBeDefined()
  })

  // GET attaches the caller to the session's server→client notification stream, which is why it is
  // bound on the same terms rather than left as the "harmless" verb.
  it('refuses a GET that names another attempt', async () => {
    const sessionId = await openSession(`${h.url}/attempt?attempt=5`)

    const res = await fetch(`${h.url}/attempt?attempt=999`, {
      method: 'GET',
      headers: { accept: 'text/event-stream', 'mcp-session-id': sessionId },
    })
    expect(res.status).toBe(404)
  })

  // The editor route has no attempt id to disagree with, and this is the assertion that says the
  // binding did not leak onto it: `/api/mcp` behaves for a well-behaved editor client exactly as it
  // did before any of this existed.
  it('leaves the editor route alone — it has no attempt id to check', async () => {
    const { client, sessionId } = await connect(h)
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['kb.search'])
    expect(h.registry.get(sessionId(), 'editor')).toBeDefined()
  })
})

// FIX ROUND 1, and the gap it closes is the whole feature: every other budget test builds its own
// server by calling `buildMcpServer` directly, so ALL of them stay green if `McpSessionRegistry.open`
// hands an agent session the EDITOR descriptor — the ledger would then never be reached, the runId
// would fall back to `mcp:<sessionId>`, and the budget would simply not exist in production.
//
// This is the only test that drives the production path end to end: a real MCP client on the attempt
// route, through `configureApp`'s wiring, into the registry's own `open()`. Verified to redden by
// building `serverOwner` as `{ kind: 'editor', sessionId: () => transport.sessionId }` — both
// assertions fail, the runId reading `mcp:<uuid>` and the ledger reading `ok`.
describe('the attempt route is wired to the budget (UC-HARN-11)', () => {
  it('charges the attempt and audits it under attempt:<id> over real HTTP', async () => {
    // A soft line of one makes the probe below discriminating: it reads `over-soft` only if the
    // search really was this attempt's first charge.
    const ledger = new AttemptLedger(1, 3)
    const h = await serve(undefined, undefined, ledger)
    try {
      const { client } = await connectAttempt(h, '77')
      await client.callTool({ name: 'kb.search', arguments: { q: 'sepa' } })

      expect(h.calls).toHaveLength(1)
      expect((h.calls[0] as { runId?: string }).runId).toBe('attempt:77')
      expect(ledger.charge('77')).toBe('over-soft')
    } finally {
      await h.registry.closeAll()
      await h.app.close()
    }
  })

  // The other half of the same wiring: the editor route reaches no ledger at all, so a developer's
  // session cannot be stopped by a budget it never opted into, and its runId stays the session's.
  it('leaves the editor route uncharged and audited under mcp:<session>', async () => {
    const ledger = new AttemptLedger(1, 3)
    const h = await serve(undefined, undefined, ledger)
    try {
      const { client, sessionId } = await connect(h)
      await client.callTool({ name: 'kb.search', arguments: { q: 'sepa' } })

      expect((h.calls[0] as { runId?: string }).runId).toBe(`mcp:${sessionId()}`)
      // Nothing was charged, so this probe is the attempt's FIRST charge rather than its second.
      expect(ledger.charge('77')).toBe('ok')
    } finally {
      await h.registry.closeAll()
      await h.app.close()
    }
  })
})
