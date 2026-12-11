import { INestApplication, Logger } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { createServer, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { configureApp, GLOBAL_PREFIX } from '../../bootstrap'
import {
  admittedHostHeaders,
  admittedOrigins,
  describePolicy,
  hostAllowed,
  originAllowed,
  parseHostPattern,
  resolveMcpAccessPolicy,
  sdkRebindingOptions,
} from './mcp-access'
import { mcpHostFrom } from './mcp-host'
import { McpController, MCP_ROUTE } from './mcp.controller'
import { McpSessionRegistry } from './mcp-session.registry'
import type { ToolGatewayService } from '../tool-gateway.service'

// What this file exists to stop, measured against a REAL Nest server before it did:
//
//   PREFLIGHT status 204   ACAO *   ACAH content-type,mcp-session-id
//   INIT   status 200  sid 4deea2c7-…
//   CALL   status 200  leaked SECRET-DOC: true
//
// i.e. a page at https://evil.example completing the MCP handshake and reading the tool result body
// out of a developer's browser. `enableCors()`'s `ACAO: *` is inert on every other route because
// every other route needs a cookie and `*` is the mode in which a browser refuses to send one; this
// route needs no credentials, so `*` is fully permissive. Assertions below are on the REFUSAL, not
// merely on the header: CORS is enforced by the browser, a 403 is enforced here.
const gateway = {
  list: () => [
    { name: 'kb.search', axis: 'kb', kind: 'read', action: 'kb.search', title: 'Search the KB' },
  ],
  invoke: async () => ({
    tool: 'kb.search',
    outcome: 'ok',
    data: { hits: [{ text: 'SECRET-DOC' }], asOf: '2026-08-04' },
  }),
} as unknown as ToolGatewayService

const INIT_BODY = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'spec', version: '0' },
  },
})

async function freePort(): Promise<number> {
  const s = createServer()
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  const port = (s.address() as AddressInfo).port
  await new Promise<void>((r) => s.close(() => r()))
  return port
}

// `fetch` DROPS a caller-supplied Host — it is a forbidden header name in undici — so a spoofed-Host
// probe written with fetch silently measures the real host and passes no matter what the server
// does. Raw node:http is the only way to actually send one.
function rawPost(port: number, path: string, host: string, origin?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'POST',
        // Node would otherwise overwrite the Host header with the address it dialled, which is the
        // undici trap one level down: a spoofed-Host probe that silently measures the real host.
        setHost: false,
        headers: {
          host,
          ...(origin ? { origin } : {}),
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'content-length': Buffer.byteLength(INIT_BODY),
        },
      },
      (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode ?? 0))
      },
    )
    req.on('error', reject)
    req.end(INIT_BODY)
  })
}

describe('the access policy', () => {
  it('splits a host pattern into a name and an optional port, brackets and all', () => {
    expect(parseHostPattern('localhost')).toEqual({ name: 'localhost' })
    expect(parseHostPattern('localhost:3001')).toEqual({ name: 'localhost', port: '3001' })
    expect(parseHostPattern('MCP.Internal:8080')).toEqual({ name: 'mcp.internal', port: '8080' })
    expect(parseHostPattern('[::1]:3001')).toEqual({ name: '[::1]', port: '3001' })
    expect(parseHostPattern('[::1]')).toEqual({ name: '[::1]' })
    // A bare IPv6 literal is all colons and no port — reading the last group as one would turn
    // `::1` into the host `:` on port `1`, which matches nothing and admits nothing.
    expect(parseHostPattern('fe80::1')).toEqual({ name: 'fe80::1' })
  })

  it('matches a Host header by name, and by port only when the entry names one', () => {
    const exact = [parseHostPattern('mcp.internal:8080')]
    expect(hostAllowed('mcp.internal:8080', exact)).toBe(true)
    expect(hostAllowed('mcp.internal:9090', exact)).toBe(false)
    expect(hostAllowed('mcp.internal', exact)).toBe(false)
    expect(hostAllowed('evil.example:8080', exact)).toBe(false)

    // `host:*` is the escape hatch for a port that is not known in advance (a test server, a
    // container publishing an ephemeral port). It is deliberately opt-in, not the default.
    const anyPort = [parseHostPattern('127.0.0.1:*')]
    expect(hostAllowed('127.0.0.1:54321', anyPort)).toBe(true)
    expect(hostAllowed('127.0.0.1', anyPort)).toBe(true)
    expect(hostAllowed('10.0.0.5:54321', anyPort)).toBe(false)

    // A portless entry matches only a portless Host — the :80/:443 case.
    const portless = [parseHostPattern('mcp.internal')]
    expect(hostAllowed('mcp.internal', portless)).toBe(true)
    expect(hostAllowed('mcp.internal:8080', portless)).toBe(false)

    // `[::1]` and `::1` are the same host written two ways. Node puts the bracketed form in the Host
    // header; an operator writing an allow-list reaches for the bare one, and a match that compared
    // the two literally would refuse the IPv6 loopback it was told to admit.
    expect(hostAllowed('[::1]', [parseHostPattern('::1')])).toBe(true)
    expect(hostAllowed('::1', [parseHostPattern('[::1]')])).toBe(true)
    expect(hostAllowed('[::1]:3001', [parseHostPattern('[::1]:3001')])).toBe(true)
    // But `::1:3001` is a bare IPv6 literal, not "::1 on port 3001" — the brackets are what carry
    // that meaning, so it must not quietly be read as the latter.
    expect(hostAllowed('[::1]:3001', [parseHostPattern('::1:3001')])).toBe(false)
  })

  // REVIEW FIX (fix 4). `bareName` used to strip a leading `[` and a trailing `]` INDEPENDENTLY, so
  // `[h`, `h]`, `[h]` and `h` all collapsed onto the single name `h` — every one of the sixteen
  // (entry, header) pairs below was admitted, while the list handed to the SDK held one spelling.
  // Robustness rather than a hole (the guard could not widen the admitted set, and a malformed
  // authority is refused by `@hono/node-server` with 400 before either check), but "the two layers
  // cannot disagree" is this file's whole design, so it is spelled out rather than left to luck.
  //
  // The table is the full cross-product, not the one pair that was noticed: a fix applied to one
  // side of a case split is the shape this branch keeps producing.
  it.each([
    ['[h]', '[h]', true],
    ['[h]', '[h', false],
    ['[h]', 'h]', false],
    ['[h]', 'h', false],
    ['[h', '[h]', false],
    ['[h', '[h', false],
    ['[h', 'h]', false],
    ['[h', 'h', false],
    ['h]', '[h]', false],
    ['h]', '[h', false],
    ['h]', 'h]', false],
    ['h]', 'h', false],
    ['h', '[h]', false],
    ['h', '[h', false],
    ['h', 'h]', false],
    ['h', 'h', true],
    // The two spellings that ARE the same host keep folding onto each other — the reason `bareName`
    // exists at all, and the assertion that stops "reject unbalanced brackets" from becoming
    // "compare verbatim".
    ['::1', '[::1]', true],
    ['[::1]', '::1', true],
    ['::1', '[::1', false],
    ['[::1]', '::1]', false],
  ])('entry %p admits header %p: %p', (entry, header, admitted) => {
    expect(hostAllowed(header, [parseHostPattern(entry)])).toBe(admitted)
  })

  // …and the same corpus against the list the SDK is handed, because the point of the fix is that
  // the two answers agree. `admittedHostHeaders` enumerates; the guard pattern-matches; every cell
  // must come out the same, which is what the old independent stripping broke.
  it('agrees with the SDK list on every bracket spelling', () => {
    const entries = ['h', '[h]', '::1', '[fe80::2]:4711', '[h', 'h]'].map(parseHostPattern)
    const sdk = admittedHostHeaders(entries) ?? []
    const disagreements = ['h', '[h]', '[h', 'h]', '::1', '[::1]', '[fe80::2]:4711', '[::1', '::1]']
      .map((header) => ({
        header,
        guard: hostAllowed(header, entries),
        sdk: sdk.includes(header),
      }))
      .filter((row) => row.guard !== row.sdk)
    expect(disagreements).toEqual([])
    // Not vacuous: the list is non-empty and holds both spellings of the IPv6 entry.
    expect(sdk).toEqual(['h', '[h]', '[::1]', '::1', '[fe80::2]:4711'])
  })

  // The unclosed-bracket branch in `splitHost`, driven from BOTH of its callers. It had zero
  // coverage: mutating it to return a garbage name survived the whole suite. There is no port to
  // find in an unterminated literal, so the whole value stays the name — and `bareName` then refuses
  // it, which is what the row above measures from the outside.
  it('keeps an unclosed bracket whole rather than inventing a port for it', () => {
    expect(parseHostPattern('[::1')).toEqual({ name: '[::1' })
    expect(parseHostPattern('[::1:3001')).toEqual({ name: '[::1:3001' })
    expect(parseHostPattern('[MCP.Internal')).toEqual({ name: '[mcp.internal' })
    // The client's header takes the same road (`splitHostHeader`), and comes out refused.
    expect(hostAllowed('[::1', [parseHostPattern('[::1')])).toBe(false)
  })

  // A policy nothing can be spelled for enumerates to nothing — and an EMPTY list must not be handed
  // to the SDK, which skips a list it is given empty while `enableDnsRebindingProtection` goes on
  // claiming the check is enforced. Withholding it costs no agreement: the guard admits nothing here.
  it('withholds the SDK list when no entry can be spelled as a Host header', () => {
    const unspellable = [parseHostPattern('[h'), parseHostPattern('h]')]
    expect(admittedHostHeaders(unspellable)).toBeUndefined()
    expect(sdkRebindingOptions({ allowedHosts: unspellable, allowedOrigins: [] })).toEqual({
      enableDnsRebindingProtection: false,
    })
    for (const header of ['[h', 'h]', 'h', '[h]']) {
      expect(hostAllowed(header, unspellable)).toBe(false)
    }
  })

  // HTTP/1.1 requires a Host header, so its absence is a malformed or hand-rolled request — the one
  // shape an attacker controls completely. Fail-open here would be the entire bug back again, and
  // the SDK's own implementation refuses a missing Host too.
  it('refuses a request with no Host header at all', () => {
    expect(hostAllowed(undefined, [parseHostPattern('localhost:3001')])).toBe(false)
    expect(hostAllowed('', [parseHostPattern('localhost:3001')])).toBe(false)
  })

  it('matches an origin exactly, and matches nothing when the list is empty', () => {
    expect(originAllowed('https://ui.example.internal', ['https://ui.example.internal'])).toBe(true)
    // The OPERATOR's entry is folded, so the endpoint works for the browser it was written for…
    expect(originAllowed('https://ui.example.internal', ['https://UI.Example.Internal'])).toBe(true)
    expect(originAllowed('https://ui.example.internal', [' https://ui.example.internal '])).toBe(
      true,
    )
    // …but the CLIENT's header is compared verbatim, because the SDK behind this compares it
    // verbatim and cannot be told otherwise (F1). A browser never sends this — a serialised origin
    // is lower-case by construction — and admitting it here would only mean a 403 one layer down.
    expect(originAllowed('https://UI.example.internal', ['https://ui.example.internal'])).toBe(
      false,
    )
    // Not a prefix or suffix match: `https://ui.example.internal.evil.example` must not pass.
    expect(
      originAllowed('https://ui.example.internal.evil.example', ['https://ui.example.internal']),
    ).toBe(false)
    expect(originAllowed('null', [])).toBe(false)
    expect(originAllowed('https://evil.example', [])).toBe(false)
  })

  it('defaults to loopback on PORT plus the endpoint HARNESS_MCP_URL already declares', () => {
    const policy = resolveMcpAccessPolicy({
      PORT: '3001',
      HARNESS_MCP_URL: 'http://backend.default.svc:3001/api/mcp',
    } as NodeJS.ProcessEnv)
    expect(policy.allowedHosts).toEqual([
      { name: 'localhost', port: '3001' },
      { name: '127.0.0.1', port: '3001' },
      { name: '[::1]', port: '3001' },
      { name: 'backend.default.svc', port: '3001' },
    ])
    // **No origin by default.** An MCP client sends no Origin; a web page cannot omit one. So the
    // default that costs a real client nothing is the one that shuts every browser out.
    expect(policy.allowedOrigins).toEqual([])
  })

  // HARNESS FIX ROUND 3 / F-2. `HARNESS_MCP_URL` is read here AND in `harness/declaration/mcp-host`,
  // and the two used to disagree: measured before this change, `http://*/api/mcp` gave
  // `mcpHostFrom` -> undefined ("no host, no endpoint") and this function -> `{name:'*'}` on the
  // DEFAULT allow-list of the DNS-rebinding control for an UNAUTHENTICATED endpoint. Pin the
  // agreement itself, not a list of strings — a list would go stale the moment the alphabet moves.
  it.each([
    'http://*/api/mcp',
    'http://*.default.svc/api/mcp',
    'http://mcp$.internal/api/mcp',
    'http://mcp!x/api/mcp',
    'mcp://backend.default.svc/api/mcp',
    'backend.default.svc',
    '',
  ])('adds nothing here that the harness itself refuses to dial (%s)', (url) => {
    const policy = resolveMcpAccessPolicy({
      PORT: '3001',
      HARNESS_MCP_URL: url,
    } as NodeJS.ProcessEnv)
    expect(mcpHostFrom(url)).toBeUndefined()
    expect(policy.allowedHosts).toEqual([
      { name: 'localhost', port: '3001' },
      { name: '127.0.0.1', port: '3001' },
      { name: '[::1]', port: '3001' },
    ])
  })

  // The positive twin, and the reason this file cannot simply CALL `mcpHostFrom` and stop: a `Host`
  // header carries the port, the egress projection deliberately drops it. Gating on the projection
  // must not cost this file the port it exists to compare.
  it.each([
    ['http://backend.default.svc:3001/api/mcp', { name: 'backend.default.svc', port: '3001' }],
    ['https://mcp.example.internal/api/mcp', { name: 'mcp.example.internal' }],
    ['http://[::1]:3001/api/mcp', { name: '[::1]', port: '3001' }],
    ['http://backend_svc.default:8080/api/mcp', { name: 'backend_svc.default', port: '8080' }],
  ])('still derives %s, port and all', (url, expected) => {
    const policy = resolveMcpAccessPolicy({
      PORT: '3001',
      HARNESS_MCP_URL: url,
    } as NodeJS.ProcessEnv)
    expect(mcpHostFrom(url)).toBeDefined()
    expect(policy.allowedHosts[3]).toEqual(expected)
  })

  it('takes the explicit lists over the defaults, and reads an empty value as unset', () => {
    const explicit = resolveMcpAccessPolicy({
      MCP_ALLOWED_HOSTS: 'mcp.internal:8080, localhost:*',
      MCP_ALLOWED_ORIGINS: 'https://ui.example.internal',
      PORT: '3001',
      HARNESS_MCP_URL: 'http://backend.default.svc:3001/api/mcp',
    } as NodeJS.ProcessEnv)
    expect(explicit.allowedHosts).toEqual([
      { name: 'mcp.internal', port: '8080' },
      { name: 'localhost', port: '*' },
    ])
    expect(explicit.allowedOrigins).toEqual(['https://ui.example.internal'])

    // `.env.example` lists every optional key with an empty value, so an operator who copies it and
    // fills in only what they need must not silently 403 their own endpoint. Empty === unset.
    const empty = resolveMcpAccessPolicy({
      MCP_ALLOWED_HOSTS: '',
      MCP_ALLOWED_ORIGINS: ' , ',
      PORT: '3001',
    } as NodeJS.ProcessEnv)
    expect(hostAllowed('localhost:3001', empty.allowedHosts)).toBe(true)
    expect(empty.allowedOrigins).toEqual([])
  })

  // The SDK transport carries its own Host/Origin check. It gets the SAME policy — but it compares
  // the whole Host header verbatim and has no way to express `host:*`, so handing it a wildcard list
  // would make it STRICTER than the guard and 403 requests the policy admits. The invariant is that
  // the SDK is equal or looser, never stricter.
  //
  // ⚠️ This test asserts the SHAPE of the options object and nothing else. It was, until F1, the
  // whole of what the file called "the invariant, mechanised" — and it was green while the SDK was
  // in fact refusing requests the policy admitted. The mechanisation is the two tests below it and
  // the `one corpus, both layers` suite at the bottom of this file, which compare DECISIONS.
  it('hands the SDK the policy it can express, and withholds the one it cannot', () => {
    expect(
      sdkRebindingOptions({
        allowedHosts: [parseHostPattern('localhost:3001'), parseHostPattern('mcp.internal')],
        allowedOrigins: [],
      }),
    ).toEqual({
      allowedHosts: ['localhost:3001', 'mcp.internal'],
      enableDnsRebindingProtection: true,
    })

    expect(
      sdkRebindingOptions({
        allowedHosts: [parseHostPattern('localhost:3001'), parseHostPattern('127.0.0.1:*')],
        allowedOrigins: ['https://ui.example.internal'],
      }),
    ).toEqual({
      allowedOrigins: ['https://ui.example.internal'],
      enableDnsRebindingProtection: true,
    })

    // Nothing expressible => the flag stays off rather than being switched on over two empty lists,
    // which the SDK would treat as "validate nothing" while the name says otherwise.
    expect(
      sdkRebindingOptions({ allowedHosts: [parseHostPattern('a:*')], allowedOrigins: [] }),
    ).toEqual({ enableDnsRebindingProtection: false })

    // An EMPTY host list is the same trap wearing a different shape: the SDK skips a list it is
    // given empty, so passing one would leave `enableDnsRebindingProtection: true` checking nothing.
    expect(sdkRebindingOptions({ allowedHosts: [], allowedOrigins: [] })).toEqual({
      enableDnsRebindingProtection: false,
    })
  })

  // **The invariant, actually mechanised (REVIEW FIX F1) — part 1 of 2.**
  //
  // The guard decides with a pattern match (`hostAllowed`); the SDK decides with `includes` over the
  // array `sdkRebindingOptions` hands it. Two comparisons, one policy — so the only thing worth
  // testing is whether they ADMIT THE SAME STRINGS. Every expectation below is written out
  // absolutely, not derived from either implementation, so a mutation that breaks both identically
  // (say, admitting nothing) fails here rather than agreeing with itself.
  //
  // The corpus is where the two nearly parted company: operator casing (`MCP.Internal`), client
  // casing (`LocalHost`), both spellings of an IPv6 literal, a portless entry, a port the entry did
  // not name, and an origin the operator padded with spaces.
  const CORPUS_HOSTS = '127.0.0.1:4711, localhost:4711, MCP.Internal, ::1, [fe80::2]:4711'
  const CORPUS_ORIGINS = ' https://UI.Example.Internal , https://ops.example.internal '
  const corpusPolicy = () =>
    resolveMcpAccessPolicy({
      MCP_ALLOWED_HOSTS: CORPUS_HOSTS,
      MCP_ALLOWED_ORIGINS: CORPUS_ORIGINS,
    } as NodeJS.ProcessEnv)

  // `[host header, is it admitted]`. Note `::1` and `[::1]` are BOTH admitted: `hostAllowed` treats
  // them as one host, so a list carrying only one of them would make the SDK stricter than the guard.
  const HOST_CORPUS: [string, boolean][] = [
    ['127.0.0.1:4711', true],
    ['localhost:4711', true],
    ['LocalHost:4711', false],
    ['localhost', false],
    ['localhost:4712', false],
    ['127.0.0.1', false],
    ['mcp.internal', true],
    ['MCP.Internal', false],
    ['mcp.internal:4711', false],
    ['[::1]', true],
    ['::1', true],
    ['[::1]:4711', false],
    ['::1:4711', false],
    // An IPv6 entry that DOES name a port: only the bracketed spelling is a legal Host header, so
    // that is the only one either layer may admit.
    ['[fe80::2]:4711', true],
    ['fe80::2:4711', false],
    ['[fe80::2]', false],
    ['attacker.example', false],
    ['evil.example:4711', false],
  ]

  const ORIGIN_CORPUS: [string, boolean][] = [
    ['https://ui.example.internal', true],
    ['https://ops.example.internal', true],
    ['https://UI.Example.Internal', false],
    ['https://ui.example.internal.evil.example', false],
    ['https://evil.example', false],
    ['null', false],
  ]

  it('admits exactly the Host headers it hands the SDK to admit', () => {
    const policy = corpusPolicy()
    const sdkList = admittedHostHeaders(policy.allowedHosts)
    expect(sdkList).toBeDefined()
    for (const [header, admitted] of HOST_CORPUS) {
      expect({
        header,
        guard: hostAllowed(header, policy.allowedHosts),
        sdk: (sdkList as string[]).includes(header),
      }).toEqual({ header, guard: admitted, sdk: admitted })
    }
  })

  it('admits exactly the Origins it hands the SDK to admit', () => {
    const policy = corpusPolicy()
    const sdkList = admittedOrigins(policy.allowedOrigins)
    for (const [origin, admitted] of ORIGIN_CORPUS) {
      expect({
        origin,
        guard: originAllowed(origin, policy.allowedOrigins),
        sdk: sdkList.includes(origin),
      }).toEqual({ origin, guard: admitted, sdk: admitted })
    }
    // The operator wrote one entry padded and one in mixed case; what reaches the SDK is neither.
    expect(sdkList).toEqual(['https://ui.example.internal', 'https://ops.example.internal'])
  })

  // The boot line is the only artefact an operator has when their client starts getting 403s, so it
  // must name the origin the two layers ACTUALLY admit rather than the text that was typed.
  it('says the origin it will admit, not the one the operator typed', () => {
    const said = describePolicy(
      resolveMcpAccessPolicy({
        MCP_ALLOWED_HOSTS: 'mcp.internal:8443',
        MCP_ALLOWED_ORIGINS: 'https://UI.Example.Internal',
      } as NodeJS.ProcessEnv),
    )
    expect(said).toContain('https://ui.example.internal')
    expect(said).not.toContain('UI.Example.Internal')
  })

  // Where the mechanisation STOPS, stated as a test rather than as a comment: a `host:*` policy
  // cannot be written as a list of Host headers, so the SDK is handed none and checks no host at
  // all — looser, which the invariant permits, and the reason such a deployment has exactly one
  // host check and must not be assembled without `configureApp`.
  it('stops at host:*, where the SDK has no vocabulary and is given nothing', () => {
    expect(admittedHostHeaders([parseHostPattern('127.0.0.1:*')])).toBeUndefined()
    expect(hostAllowed('127.0.0.1:65535', [parseHostPattern('127.0.0.1:*')])).toBe(true)
    expect(
      sdkRebindingOptions({ allowedHosts: [parseHostPattern('127.0.0.1:*')], allowedOrigins: [] }),
    ).toEqual({ enableDnsRebindingProtection: false })
  })

  // The default is FAIL-CLOSED: a deployment reached under any name but loopback or HARNESS_MCP_URL
  // gets 403s until it sets MCP_ALLOWED_HOSTS. That is the right default for an unauthenticated
  // read-everything endpoint, but only if the operator is told — otherwise the symptom is a working
  // backend whose MCP endpoint refuses everything for no visible reason. Said once at boot, not once
  // per refusal: an endpoint that logs a line per rejected probe is a log-flood vector.
  it('says at boot which hosts and origins it will accept', async () => {
    const saved = process.env.MCP_ALLOWED_HOSTS
    process.env.MCP_ALLOWED_HOSTS = 'mcp.example.internal:8443'
    const said = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
    const moduleRef = await Test.createTestingModule({ controllers: [] }).compile()
    const app = moduleRef.createNestApplication()
    try {
      // `configureApp`, not the helper directly: the call site is the thing that has to happen.
      configureApp(app)
      const lines = said.mock.calls.map((c) => String(c[0]))
      const line = lines.find((l) => l.includes('MCP access control'))
      expect(line).toContain('mcp.example.internal:8443')
      expect(line).toContain('none')
      expect(line).toContain('MCP_ALLOWED_ORIGINS')
    } finally {
      said.mockRestore()
      await app.close()
      if (saved === undefined) delete process.env.MCP_ALLOWED_HOSTS
      else process.env.MCP_ALLOWED_HOSTS = saved
    }
  })
})

// The guard and the scrub, on a real Nest server wired by the production `configureApp`.
describe('the MCP endpoint against a browser', () => {
  let app: INestApplication
  let registry: McpSessionRegistry
  let port: number
  let url: string
  const saved = process.env.MCP_ALLOWED_HOSTS
  const savedOrigins = process.env.MCP_ALLOWED_ORIGINS
  const EVIL = 'https://evil.example'

  beforeAll(async () => {
    port = await freePort()
    // The exact host the server is reached on, so every refusal below is about the ORIGIN rather
    // than about the host incidentally being wrong.
    process.env.MCP_ALLOWED_HOSTS = `127.0.0.1:${port}`
    delete process.env.MCP_ALLOWED_ORIGINS
    registry = new McpSessionRegistry(gateway)
    const moduleRef = await Test.createTestingModule({
      controllers: [McpController],
      providers: [{ provide: McpSessionRegistry, useValue: registry }],
    }).compile()
    app = moduleRef.createNestApplication()
    configureApp(app)
    await app.listen(port, '127.0.0.1')
    url = `http://127.0.0.1:${port}/${GLOBAL_PREFIX}/${MCP_ROUTE}`
  })

  afterAll(async () => {
    await registry.closeAll()
    await app.close()
    if (saved === undefined) delete process.env.MCP_ALLOWED_HOSTS
    else process.env.MCP_ALLOWED_HOSTS = saved
    if (savedOrigins !== undefined) process.env.MCP_ALLOWED_ORIGINS = savedOrigins
  })

  // The guard protects a PATH; the controller declares one. If those two ever disagree the guard
  // sits in front of nothing and every assertion in this file passes against a route that no longer
  // exists — a 403 for a disallowed origin is indistinguishable from a 403 on a dead path. Read off
  // the real routing metadata, which is the same technique GLOBAL_PREFIX is pinned with.
  it('guards the path the controller actually serves', () => {
    expect(Reflect.getMetadata('path', McpController)).toBe(MCP_ROUTE)
  })

  it('refuses the preflight instead of answering it with ACAO: *', async () => {
    const res = await fetch(url, {
      method: 'OPTIONS',
      headers: {
        origin: EVIL,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type,mcp-session-id',
      },
    })
    await res.text()
    expect(res.status).toBe(403)
    expect(res.headers.get('access-control-allow-origin')).toBeNull()
    // The reflected `mcp-session-id` was the other half of what made the handshake reachable.
    expect(res.headers.get('access-control-allow-headers')).toBeNull()
  })

  it('refuses the handshake itself, so no session is ever minted for a web page', async () => {
    const before = registry.size
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        origin: EVIL,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: INIT_BODY,
    })
    const body = await res.text()
    expect(res.status).toBe(403)
    expect(res.headers.get('mcp-session-id')).toBeNull()
    // The refusal happens before the transport, so it costs no session — which also means a page
    // cannot evict a live client by spraying handshakes at the ceiling.
    expect(registry.size).toBe(before)
    // And it does not echo the client's own text back at it, for the same reason the 404 for an
    // unknown session id does not echo the session id: this is an unauthenticated endpoint, and the
    // status is what a client acts on. The env key names are the operator's route to the answer.
    expect(body).not.toContain(EVIL)
    expect(body).toContain('MCP_ALLOWED_HOSTS')
  })

  it('refuses a spoofed Host, which is the DNS-rebinding path', async () => {
    expect(await rawPost(port, `/${GLOBAL_PREFIX}/${MCP_ROUTE}`, 'attacker.example')).toBe(403)
    expect(await rawPost(port, `/${GLOBAL_PREFIX}/${MCP_ROUTE}`, `127.0.0.1:${port}`)).toBe(200)
  })

  // The attempt route is a CHILD of /api/mcp deliberately (design §4): the guard prefix-matches, so
  // a child inherits the protection a sibling route would have needed a second mount for. If this
  // ever fails, the attempt endpoint is answering requests from hosts the policy refuses.
  it('guards the attempt route, because it sits under the guarded prefix', async () => {
    expect(
      await rawPost(port, `/${GLOBAL_PREFIX}/${MCP_ROUTE}/attempt?attempt=77`, 'attacker.example'),
    ).toBe(403)
  })

  // Express routing is case-insensitive by default, so `/API/mcp` reaches the same controller. A
  // guard that compared paths case-sensitively would be a bypass spelled in capitals.
  it('is not bypassed by spelling the route differently', async () => {
    for (const path of ['/API/MCP', '/api/Mcp', '/api/mcp/']) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: 'POST',
        headers: {
          origin: EVIL,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: INIT_BODY,
      })
      await res.text()
      expect({ path, status: res.status }).toEqual({ path, status: 403 })
    }
  })

  it('still serves the client that has no Origin, and leaves it no ACAO: * either', async () => {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: INIT_BODY,
    })
    await res.text()
    expect(res.status).toBe(200)
    expect(res.headers.get('mcp-session-id')).toBeTruthy()
    // The scrub: `enableCors()` wrote `*` onto this response and it was taken back before flushing.
    expect(res.headers.get('access-control-allow-origin')).toBeNull()
  })

  // The fix must be route-scoped. Weakening CORS for the rest of the app to protect one endpoint
  // would trade a real hole for a much larger behaviour change nobody asked for.
  //
  // **The preflight alone cannot show that** (REVIEW FIX F2), and asserting only on it was the second
  // instance of the shape the previous round set out to eliminate: `cors()` TERMINATES an OPTIONS
  // request, so the scrub never runs on a preflight and deleting the scrub's own route check —
  // stripping `ACAO` from every response in the app — left this test green. The real requests below
  // are what the scrub actually runs on. MEASURED with the route check deleted: `ACAO` gone from a
  // GET and a POST to an unrelated route.
  it('changes nothing about CORS on any other route', async () => {
    const preflight = await fetch(`http://127.0.0.1:${port}/${GLOBAL_PREFIX}/anything-else`, {
      method: 'OPTIONS',
      headers: { origin: EVIL, 'access-control-request-method': 'GET' },
    })
    await preflight.text()
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*')

    // A real request, which is the only kind the scrub is reached by. The route does not exist, so
    // Nest answers 404 — after the middleware chain has run, which is exactly the point: `ACAO: *`
    // is written by `cors()` and must still be there.
    for (const method of ['GET', 'POST'] as const) {
      const res = await fetch(`http://127.0.0.1:${port}/${GLOBAL_PREFIX}/anything-else`, {
        method,
        headers: {
          origin: EVIL,
          ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
        },
        ...(method === 'POST' ? { body: '{}' } : {}),
      })
      await res.text()
      expect({ method, acao: res.headers.get('access-control-allow-origin') }).toEqual({
        method,
        acao: '*',
      })
    }
  })
})

describe('an origin a deployment has explicitly admitted', () => {
  let app: INestApplication
  let registry: McpSessionRegistry
  let port: number
  let url: string
  const saved = { hosts: process.env.MCP_ALLOWED_HOSTS, origins: process.env.MCP_ALLOWED_ORIGINS }
  const FRIEND = 'https://ui.example.internal'

  beforeAll(async () => {
    port = await freePort()
    process.env.MCP_ALLOWED_HOSTS = `127.0.0.1:${port}`
    process.env.MCP_ALLOWED_ORIGINS = FRIEND
    registry = new McpSessionRegistry(gateway)
    const moduleRef = await Test.createTestingModule({
      controllers: [McpController],
      providers: [{ provide: McpSessionRegistry, useValue: registry }],
    }).compile()
    app = moduleRef.createNestApplication()
    configureApp(app)
    await app.listen(port, '127.0.0.1')
    url = `http://127.0.0.1:${port}/${GLOBAL_PREFIX}/${MCP_ROUTE}`
  })

  afterAll(async () => {
    await registry.closeAll()
    await app.close()
    for (const [key, value] of [
      ['MCP_ALLOWED_HOSTS', saved.hosts],
      ['MCP_ALLOWED_ORIGINS', saved.origins],
    ] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  it('gets the exact origin back, never the wildcard, on the preflight', async () => {
    const res = await fetch(url, {
      method: 'OPTIONS',
      headers: {
        origin: FRIEND,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type,mcp-session-id',
      },
    })
    await res.text()
    expect(res.status).toBe(204)
    expect(res.headers.get('access-control-allow-origin')).toBe(FRIEND)
    expect(res.headers.get('vary')).toMatch(/Origin/i)
    expect(res.headers.get('access-control-allow-headers')).toContain('mcp-session-id')
  })

  // Without `Access-Control-Expose-Headers` a browser client cannot READ `mcp-session-id`, so the
  // handshake succeeds and the session is unusable — the scrub is what makes an admitted origin
  // actually work, not just a tidier header.
  it('can read the session id the handshake hands back', async () => {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        origin: FRIEND,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: INIT_BODY,
    })
    await res.text()
    expect(res.status).toBe(200)
    expect(res.headers.get('access-control-allow-origin')).toBe(FRIEND)
    expect(res.headers.get('access-control-expose-headers')).toContain('mcp-session-id')
  })

  it('still refuses every other origin', async () => {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        origin: 'https://evil.example',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: INIT_BODY,
    })
    await res.text()
    expect(res.status).toBe(403)
  })
})

// The other half of the same pair, and the reason it exists: with BOTH layers on, deleting the
// guard's host check leaves everything green, because the SDK transport refuses the same request one
// layer down. Two checks that cover for each other are two checks neither of which is tested. Here
// the transport's own list is switched off (a `:*` policy, which mcp-access withholds from the SDK)
// so the 403 below can only have come from the guard.
describe('the route guard, with the transport check switched off behind it', () => {
  let app: INestApplication
  let registry: McpSessionRegistry
  let port: number
  const saved = process.env.MCP_ALLOWED_HOSTS

  beforeAll(async () => {
    port = await freePort()
    process.env.MCP_ALLOWED_HOSTS = `127.0.0.1:${port}`
    registry = new McpSessionRegistry(gateway, undefined, {
      allowedHosts: [parseHostPattern('127.0.0.1:*'), parseHostPattern('attacker.example')],
      allowedOrigins: [],
    })
    const moduleRef = await Test.createTestingModule({
      controllers: [McpController],
      providers: [{ provide: McpSessionRegistry, useValue: registry }],
    }).compile()
    app = moduleRef.createNestApplication()
    configureApp(app)
    await app.listen(port, '127.0.0.1')
  })

  afterAll(async () => {
    await registry.closeAll()
    await app.close()
    if (saved === undefined) delete process.env.MCP_ALLOWED_HOSTS
    else process.env.MCP_ALLOWED_HOSTS = saved
  })

  it('refuses a spoofed Host on its own', async () => {
    expect(await rawPost(port, `/${GLOBAL_PREFIX}/${MCP_ROUTE}`, 'attacker.example')).toBe(403)
    expect(await rawPost(port, `/${GLOBAL_PREFIX}/${MCP_ROUTE}`, `127.0.0.1:${port}`)).toBe(200)
  })
})

// The registry's OWN check, with the route guard deliberately absent. `configureApp` is what installs
// the guard, so a server assembled without it — a future refactor, another entry point, a test — has
// only what `McpSessionRegistry.open()` passed to the transport. This is the test that fails if the
// `sdkRebindingOptions(this.access)` spread is deleted from `open()`.
describe('the transport check, with no route guard in front of it', () => {
  let app: INestApplication
  let registry: McpSessionRegistry
  let port: number

  beforeAll(async () => {
    port = await freePort()
    registry = new McpSessionRegistry(gateway, undefined, {
      allowedHosts: [parseHostPattern(`127.0.0.1:${port}`)],
      allowedOrigins: [],
    })
    const moduleRef = await Test.createTestingModule({
      controllers: [McpController],
      providers: [{ provide: McpSessionRegistry, useValue: registry }],
    }).compile()
    app = moduleRef.createNestApplication()
    app.setGlobalPrefix(GLOBAL_PREFIX)
    await app.listen(port, '127.0.0.1')
  })

  afterAll(async () => {
    await registry.closeAll()
    await app.close()
  })

  it('refuses a spoofed Host on its own', async () => {
    expect(await rawPost(port, `/${GLOBAL_PREFIX}/${MCP_ROUTE}`, 'attacker.example')).toBe(403)
    expect(await rawPost(port, `/${GLOBAL_PREFIX}/${MCP_ROUTE}`, `127.0.0.1:${port}`)).toBe(200)
  })

  // REVIEW FIX F4: this layer used to ALLOCATE BEFORE IT REFUSED. `McpController` builds the
  // transport (and with it a `Server` and its handler map) and only then calls `handleRequest`,
  // which is where the transport's own Host check answers 403 — before `onsessioninitialized`, so
  // nothing registered it, `closeAll` could not see it and `MAX_MCP_SESSIONS` did not count it.
  // MEASURED before the fix, exactly this shape: 5 built, **0 closed**, registry.size unchanged.
  it('closes the transport a refused handshake built, instead of leaking it', async () => {
    const registered = registry.size
    const closed: unknown[] = []
    const realClose = StreamableHTTPServerTransport.prototype.close
    const closeSpy = jest
      .spyOn(StreamableHTTPServerTransport.prototype, 'close')
      .mockImplementation(async function (this: StreamableHTTPServerTransport) {
        closed.push(this)
        await realClose.call(this)
      })
    const openSpy = jest.spyOn(registry, 'open')
    try {
      const statuses: number[] = []
      for (let i = 0; i < 5; i++) {
        statuses.push(await rawPost(port, `/${GLOBAL_PREFIX}/${MCP_ROUTE}`, 'attacker.example'))
      }
      expect(statuses).toEqual([403, 403, 403, 403, 403])
      expect({
        built: openSpy.mock.calls.length,
        closed: closed.length,
        size: registry.size,
      }).toEqual({ built: 5, closed: 5, size: registered })
    } finally {
      closeSpy.mockRestore()
      openSpy.mockRestore()
    }
  })

  // The other half of F4, and the reason the fix is a `sessionId` check and not "close it always":
  // a handshake that SUCCEEDS must keep its transport. Deleting the `if (transport.sessionId) return`
  // line makes this fail while the test above still passes.
  it('keeps the transport a successful handshake built', async () => {
    const before = registry.size
    expect(await rawPost(port, `/${GLOBAL_PREFIX}/${MCP_ROUTE}`, `127.0.0.1:${port}`)).toBe(200)
    expect(registry.size).toBe(before + 1)
  })
})

// **The invariant, actually mechanised (REVIEW FIX F1) — part 2 of 2: against the REAL SDK.**
//
// Part 1 compares the guard's match with the list the SDK is handed. It cannot tell whether the SDK
// really compares that list the way we believe (`includes`, verbatim), nor whether `open()` still
// hands it over at all. So: the same corpus, twice over real HTTP — once through `configureApp`
// (guard + transport) and once against a server with NO guard, where only the transport's own check
// can answer. Every row must produce the SAME admission on both, and it must be the one written down
// in the table.
//
// Raw `node:http` with `setHost: false` throughout: `fetch` drops a caller-supplied Host.
describe('one corpus, both layers', () => {
  const HOSTS = '127.0.0.1:4711, localhost:4711, MCP.Internal, ::1, [fe80::2]:4711'
  const ORIGINS = ' https://UI.Example.Internal , https://ops.example.internal '
  const policy = resolveMcpAccessPolicy({
    MCP_ALLOWED_HOSTS: HOSTS,
    MCP_ALLOWED_ORIGINS: ORIGINS,
  } as NodeJS.ProcessEnv)
  const saved = { hosts: process.env.MCP_ALLOWED_HOSTS, origins: process.env.MCP_ALLOWED_ORIGINS }

  // `[label, Host header, Origin header, admitted]`. The ports are the ones the POLICY names, not
  // the ports these servers listen on — which is the point of spoofing the Host header at all.
  //
  // `Host: ::1` unbracketed is deliberately absent, and the reason recorded here used to be wrong.
  // What is actually MEASURED: **both access checks admit it** — `hostAllowed` folds `::1` onto the
  // `::1` entry, and `admittedHostHeaders` puts the bare spelling in the list the SDK compares — and
  // the 400 comes from the Node→Web-Request conversion in the SDK's own dependency
  // (@hono/node-server), which refuses an unbracketed IPv6 authority before `handleRequest` runs.
  // So this row would read `admitted: false` while both checks said yes: it is fail-closed by the
  // HTTP layer alone, and a table that recorded it as an access decision would be recording someone
  // else's. RFC 7230 requires the brackets; `hostAllowed` accepts the bare form only so an OPERATOR
  // may write `MCP_ALLOWED_HOSTS=::1`.
  //
  // A bracket with no partner is the different case, and it belongs here: `hostAllowed` used to
  // admit `[::1` against the `::1` entry (measured `guard=true`) while the SDK list — which holds
  // `[::1]` and `::1` and not that — refused it. The row asserts the guard's own decision, so it is
  // the one that reddens if `bareName` goes back to stripping brackets independently; the 400 the
  // transport answers with says nothing either way.
  const ROWS: [string, string, string | undefined, boolean][] = [
    ['the address the list names', '127.0.0.1:4711', undefined, true],
    ['a second name for the same port', 'localhost:4711', undefined, true],
    ['the same name in a case no URL parser produces', 'LocalHost:4711', undefined, false],
    ['an entry the operator wrote in mixed case', 'mcp.internal', undefined, true],
    ['that portless entry, given a port', 'mcp.internal:4711', undefined, false],
    ['the bracketed spelling of a bare IPv6 entry', '[::1]', undefined, true],
    ['an IPv6 entry that names a port', '[fe80::2]:4711', undefined, true],
    ['a bracket with no partner, which is no spelling of the IPv6 entry', '[::1', undefined, false],
    ['a host nobody named', 'attacker.example', undefined, false],
    [
      'the browser Origin the operator wrote in mixed case',
      '127.0.0.1:4711',
      'https://ui.example.internal',
      true,
    ],
    [
      'an Origin entry the operator padded with spaces',
      '127.0.0.1:4711',
      'https://ops.example.internal',
      true,
    ],
    [
      'an Origin in a case no browser sends',
      '127.0.0.1:4711',
      'https://UI.Example.Internal',
      false,
    ],
    ['an Origin nobody named', '127.0.0.1:4711', 'https://evil.example', false],
  ]

  let guarded: { app: INestApplication; registry: McpSessionRegistry; port: number }
  let bare: { app: INestApplication; registry: McpSessionRegistry; port: number }

  async function serve(withGuard: boolean) {
    const port = await freePort()
    const registry = new McpSessionRegistry(gateway, undefined, policy)
    const moduleRef = await Test.createTestingModule({
      controllers: [McpController],
      providers: [{ provide: McpSessionRegistry, useValue: registry }],
    }).compile()
    const app = moduleRef.createNestApplication()
    if (withGuard) configureApp(app)
    else app.setGlobalPrefix(GLOBAL_PREFIX)
    await app.listen(port, '127.0.0.1')
    return { app, registry, port }
  }

  beforeAll(async () => {
    // The guarded server reads its policy from the environment, the bare one was handed the object:
    // both are `resolveMcpAccessPolicy` over the same two strings, so a divergence between them is a
    // bug in the resolver rather than in the fixture.
    process.env.MCP_ALLOWED_HOSTS = HOSTS
    process.env.MCP_ALLOWED_ORIGINS = ORIGINS
    guarded = await serve(true)
    bare = await serve(false)
  })

  afterAll(async () => {
    for (const s of [guarded, bare]) {
      await s.registry.closeAll()
      await s.app.close()
    }
    for (const [key, value] of [
      ['MCP_ALLOWED_HOSTS', saved.hosts],
      ['MCP_ALLOWED_ORIGINS', saved.origins],
    ] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  it.each(ROWS)('%s', async (label, host, origin, admitted) => {
    const path = `/${GLOBAL_PREFIX}/${MCP_ROUTE}`
    const full = await rawPost(guarded.port, path, host, origin)
    const transportOnly = await rawPost(bare.port, path, host, origin)
    expect({
      label,
      guard:
        hostAllowed(host, policy.allowedHosts) &&
        (!origin || originAllowed(origin, policy.allowedOrigins)),
      full: full === 200,
      transportOnly: transportOnly === 200,
    }).toEqual({ label, guard: admitted, full: admitted, transportOnly: admitted })
  })
})
