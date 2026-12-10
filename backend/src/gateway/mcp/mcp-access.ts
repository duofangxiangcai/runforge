import { Logger } from '@nestjs/common'
import type { RequestHandler, Response } from 'express'

import { mcpHostFrom } from './mcp-host'

// Who may reach `/api/mcp` at all (REVIEW FIX, HIGH/security).
//
// What was measured against a real Nest server before this file existed:
//
//   PREFLIGHT status 204   ACAO *   ACAH content-type,mcp-session-id
//   INIT   status 200  sid 4deea2c7-…
//   CALL   status 200  leaked SECRET-DOC: true
//   SPOOFED-HOST init status 200
//
// `bootstrap.ts` calls `app.enableCors()`, whose default is `Access-Control-Allow-Origin: *` with the
// requested headers reflected back. On every OTHER route that is harmless in practice, because every
// other route needs a cookie and `ACAO: *` is precisely the mode in which a browser refuses to send
// one. This endpoint needs no credentials — by the §6 ruling it is unauthenticated — so `*` is fully
// permissive: a page at https://evil.example completes the MCP handshake and reads the tool result
// body. No DNS rebinding required; rebinding is only the fallback for the no-CORS case. That made
// /api/mcp the one browser-reachable, credential-free, read-everything surface in this backend, over
// kb.*, docs.* and prompt.read — on a service that returns documents the caller could not see in the
// source system. §11's "not for external people" does not touch it: a laptop on the LAN is enough.
//
// Two things follow, and this file is both of them:
//
//  1. **Refuse the request, do not merely withhold a header.** CORS is enforced by the browser; a
//     refusal is enforced here. Everything below answers 403 before the transport is reached, so an
//     origin outside the list never produces a response body for anything to leak.
//  2. **Route-scoped.** The global `enableCors()` stays exactly as it was for every other route. The
//     guard runs before it (so it owns this route's preflight) and the scrub runs after it (so the
//     global `ACAO: *` never reaches this route's actual responses either).
//
// The invariant that keeps the two enforcement layers from becoming "two answers waiting to differ":
// **this middleware may be stricter than the SDK transport's own check, never looser.** See
// `admittedHostHeaders` / `admittedOrigins` — one enumeration of what the policy admits, which both
// layers compare against — and `mcp-access.spec.ts`'s "one corpus, both layers" for the test that
// measures the two decisions rather than asserting the shape of the options object.
const logger = new Logger('McpAccess')

export const MCP_ALLOWED_HOSTS_ENV = 'MCP_ALLOWED_HOSTS'
export const MCP_ALLOWED_ORIGINS_ENV = 'MCP_ALLOWED_ORIGINS'

// A `Host` header value, split so a port can be compared (or deliberately not compared).
export interface HostPattern {
  name: string
  // `undefined` — the entry was written without a port, so it matches only a Host header without one
  // (i.e. a client dialling :80/:443). `'*'` — the entry was written `host:*`, matching any port.
  port?: string
}

export interface McpAccessPolicy {
  allowedHosts: HostPattern[]
  // Exact origin strings. **Empty means no browser origin may call this endpoint at all**, which is
  // the default: an MCP client (Claude Code, the SDK's StreamableHTTPClientTransport, the harness
  // Pod) sends no `Origin`, so nothing legitimate is lost, and a web page cannot omit one.
  allowedOrigins: string[]
}

// Loopback is the safe default because it is the one host on which "anybody who can reach the port"
// and "somebody already on this machine" are the same set. Ports are taken from PORT, not wildcarded
// — see `sdkRebindingOptions`: an exact default is what lets the SDK enforce the same list.
//
// `HARNESS_MCP_URL` joins it because that key ALREADY declares, as deployment config, the address the
// Pod dials — the same reasoning `mcpHostFrom` gives for projecting that URL onto `guardrail.egress`
// rather than asking operators for a second, hand-kept host, and since harness fix round 3 this is
// literally that function rather than a private copy of its argument (see `hostOf`). Deriving it
// here means the one deployment that is supposed to reach this endpoint cannot drift out of its own
// allow-list — and cannot be admitted here under a name the harness itself refuses to dial.
function defaultHosts(env: NodeJS.ProcessEnv): HostPattern[] {
  const port = (env.PORT ?? '3001').trim() || '3001'
  const hosts = ['localhost', '127.0.0.1', '[::1]'].map((name) => ({ name, port }))
  const declared = hostOf(env.HARNESS_MCP_URL)
  return declared ? [...hosts, declared] : hosts
}

// HARNESS FIX ROUND 3 / F-2. This used to be a PRIVATE parse that cited `mcpHostFrom`'s reasoning
// as its justification while not calling it — and the two then disagreed for exactly the values
// REQ-0037's F-1 was measured with. Measured before this change: for `http://*/api/mcp`,
// `http://*.default.svc/…`, `http://mcp$.internal/…` and `http://mcp!x/…`, `mcpHostFrom` answered
// "no host, so no endpoint" while this function put `{name:'*'}`, `{name:'mcp$.internal'}` … on the
// DEFAULT allow-list of the DNS-rebinding control guarding an UNAUTHENTICATED endpoint. The impact
// was low (`hostAllowed` compares `entry.name` verbatim, so `{name:'*'}` admits only a literal
// `Host: *`, which a browser cannot send, and the same array goes to the SDK so both layers stayed
// consistent with each other) — but "one endpoint, one variable, one answer" was simply not true.
//
// So ASK the projection first, then take the port. `mcpHostFrom` decides whether there is a host at
// all; `.host` supplies the `:port` that a `Host` header carries and the egress projection
// deliberately drops. This can only ever REMOVE an entry from the default list, never add one, so
// the middleware stays STRICTER than the SDK and never looser — the invariant Task 12 mechanised.
// FIX ROUND 4 / MINOR. The version round 3 shipped kept a `try/catch` and a `host ? … : undefined`
// ternary around the second parse. Both were UNREACHABLE the moment `mcpHostFrom(raw)` had already
// answered: it has itself run `new URL(raw)` without throwing and returned a non-empty `hostname`,
// and `.host` is `hostname` plus an optional `:port`, so it can be neither a throw nor `''`.
// Measured: stripping both survived 1454/1454 over src/harness/ src/workflow/ src/gateway/mcp/.
// Round 3 spent a paragraph telling readers that the equivalent dead branch in
// `guardrail/egress.ts` is deliberate redundancy; the branch it CREATED here got no such note, so
// the next reader would have had to re-derive the argument. It is simplified instead, which also
// removes the `raw as string` cast: `!raw ||` narrows `raw` to `string` for the compiler, and it is
// the same condition `mcpHostFrom` applies internally, so the guard has not moved.
function hostOf(url: string | undefined): HostPattern | undefined {
  const raw = url?.trim()
  if (!raw || !mcpHostFrom(raw)) return undefined
  // `host`, not `hostname`: the Host header carries the port whenever the client dialled one, so
  // the port is part of the identity being matched here (unlike the egress projection, which is a
  // host name only).
  return parseHostPattern(new URL(raw).host)
}

// Parse an OPERATOR's allow-list entry. Folded to lower case, because the operator writes this by
// hand and `MCP_ALLOWED_HOSTS=MCP.Internal` plainly means the host `mcp.internal`.
export function parseHostPattern(value: string): HostPattern {
  return splitHost(value.trim().toLowerCase())
}

// Parse a CLIENT's `Host` header. Deliberately NOT folded — see `hostAllowed`.
function splitHostHeader(value: string): HostPattern {
  return splitHost(value)
}

function splitHost(v: string): HostPattern {
  if (v.startsWith('[')) {
    // A bracketed IPv6 literal: everything through `]` is the name, an optional `:port` follows.
    const end = v.indexOf(']')
    // An opening bracket that never closes (`[::1`). The whole value stays the name and `bareName`
    // refuses it below — there is no port to find here, and reading the last colon group of an
    // unterminated literal as one would be the parser inventing structure the operator did not
    // write. Reachable from BOTH callers: `parseHostPattern` takes operator text, `splitHostHeader`
    // takes a client's header, and `mcp-access.spec.ts` drives it from each.
    if (end === -1) return { name: v }
    const rest = v.slice(end + 1)
    return rest.startsWith(':') ? { name: v.slice(0, end + 1), port: rest.slice(1) } : { name: v }
  }
  const first = v.indexOf(':')
  if (first === -1) return { name: v }
  // Two or more colons and no brackets is a bare IPv6 literal, which carries no port.
  if (v.includes(':', first + 1)) return { name: v }
  return { name: v.slice(0, first), port: v.slice(first + 1) }
}

// The one name two spellings of the same host share, or `undefined` for a value that is not a host
// name in any spelling.
//
// `[::1]` and `::1` ARE the same host written two ways: the Host header uses the bracketed form and
// an operator may well write either, so both have to fold onto `::1`.
//
// REVIEW FIX (robustness, not a hole). This used to strip a leading `[` and a trailing `]`
// INDEPENDENTLY, which collapsed `[h`, `h]`, `[h]` and `h` onto one name — measured over a 16×18
// corpus, 22 (config, header) pairs where this guard admitted and the list handed to the SDK did not,
// and none the other way round, so it could never widen the admitted set; `@hono/node-server` also
// answers 400 to a malformed authority before either check runs. Still wrong: a bracket with no
// partner is not a spelling of anything, and "the guard and the SDK never disagree" is the property
// this file is built around rather than a coincidence to be re-derived. Now:
//
//   `[::1]` / `::1` -> `::1`   the two legal spellings, folded (unchanged)
//   `[h]`           -> `[h]`   brackets are the IP-literal form (RFC 7230), so a bracketed name that
//                              holds no `:` is matched verbatim and folds onto nothing
//   `[h` / `h]`     -> refused, and `hostHeaderForms` emits nothing for it, so both layers agree
function bareName(s: string): string | undefined {
  const open = s.startsWith('[')
  const close = s.endsWith(']')
  if (open !== close) return undefined
  if (!open) return s
  const inner = s.slice(1, -1)
  return inner.includes(':') ? inner : s
}

function sameName(a: string, b: string): boolean {
  const name = bareName(a)
  return name !== undefined && name === bareName(b)
}

// The CLIENT's `Host` is compared VERBATIM; only the operator's entry was folded (`parseHostPattern`).
//
// That asymmetry is the F1 fix and it is deliberate. The SDK transport behind this guard compares the
// header verbatim — `this._allowedHosts.includes(hostHeader)`, webStandardStreamableHttp.js:150 — and
// exposes no hook to change that. A guard that lower-cased the header would therefore ADMIT
// `Host: LocalHost:3001` and then watch the layer behind it answer 403 `Invalid Host header`, which is
// exactly the "two answers waiting to differ" this file opens by forbidding. MEASURED before the fix,
// with `MCP_ALLOWED_HOSTS=localhost:<port>`: `Host: LocalHost:<port>` → 403 from the SDK, past a guard
// that had admitted it.
//
// Nothing is lost end-to-end. Such a request was already refused (one layer down), so no client's
// outcome changes — only which layer says no, and what it says: the guard's 403 names
// `MCP_ALLOWED_HOSTS`, the SDK's echoes the client's own header back. And no real client sends a
// mixed-case authority: WHATWG URL parsing lower-cases it, so anything that builds a request from a
// URL — browsers, undici, the MCP client transport, curl — is already sending the folded form.
export function hostAllowed(header: string | undefined, allowed: HostPattern[]): boolean {
  // HTTP/1.1 requires a Host header. Its absence is not a reason to skip the check — the SDK's own
  // implementation treats a missing Host as a refusal too, and fail-open here would be the whole bug.
  if (!header) return false
  const got = splitHostHeader(header)
  return allowed.some(
    (entry) => sameName(entry.name, got.name) && (entry.port === '*' || entry.port === got.port),
  )
}

// Same shape, same reason: the entry is folded, the client's `Origin` is compared verbatim. This is
// the SDK's exact operation (`this._allowedOrigins.includes(originHeader)`, :157) over the exact
// array `sdkRebindingOptions` hands it, so on the origin axis the two layers cannot disagree at all.
export function originAllowed(origin: string, allowed: string[]): boolean {
  return admittedOrigins(allowed).includes(origin)
}

// Every `Origin` header value this policy admits.
//
// Folding the ENTRY is the other half of the F1 fix. A serialised origin is lower-case by
// construction (WHATWG URL lower-cases scheme and host), so `MCP_ALLOWED_ORIGINS=https://UI.Example
// .Internal` is an operator naming the origin `https://ui.example.internal` — the only thing a browser
// will ever send. MEASURED before the fix, on that configuration: the browser's lower-cased Origin
// got 403 `Invalid Origin header` from the SDK, on a response carrying
// `Access-Control-Allow-Origin: https://ui.example.internal` — the guard admitting and the SDK refusing
// the same request, on the one configuration this endpoint's CORS support exists to enable.
export function admittedOrigins(allowed: string[]): string[] {
  return allowed.map((entry) => entry.trim().toLowerCase())
}

// Every `Host` header value this policy admits — or `undefined` when the policy cannot be written as
// a finite list of them, which is `host:*` and only `host:*`.
//
// This is the enumeration `hostAllowed`'s pattern match is required to agree with, and handing the
// same array to the SDK is what makes "the second check can never refuse what the policy admits" a
// property of one list rather than of two independently written comparisons.
export function admittedHostHeaders(allowed: HostPattern[]): string[] | undefined {
  // An empty list is withheld for a different reason (see `sdkRebindingOptions`): the SDK skips a
  // list it is given empty, so passing one turns its protection flag into a claim it does not keep.
  if (allowed.length === 0) return undefined
  if (allowed.some((h) => h.port === '*')) return undefined
  const forms = allowed.flatMap(hostHeaderForms)
  // The same rule reached by a different road: a policy whose every entry is unspellable as a Host
  // header (an unbalanced bracket — see `bareName`) enumerates to nothing. The guard admits nothing
  // for such an entry either, so withholding the list costs the two layers no agreement, whereas
  // PASSING an empty one would switch the SDK's host check off while `enableDnsRebindingProtection`
  // went on claiming it was enforced.
  return forms.length > 0 ? forms : undefined
}

// Both spellings of an IPv6 literal, because `sameName` admits both — so a list carrying only one of
// them would make the SDK stricter than the guard for the other. With a port there is only one legal
// spelling: a `Host` header that carries a port MUST bracket an IPv6 literal, and `::1:3001` parses
// as a bare IPv6 name that `hostAllowed` refuses, so emitting it would make the SDK LOOSER instead.
function hostHeaderForms(h: HostPattern): string[] {
  const bare = bareName(h.name)
  // Nothing, for an entry no Host header can be spelled as — which is exactly the set `sameName`
  // now refuses, so the SDK is handed neither more nor less than the guard admits.
  if (bare === undefined) return []
  const v6 = bare.includes(':')
  if (h.port !== undefined) return [`${v6 ? `[${bare}]` : bare}:${h.port}`]
  return v6 ? [`[${bare}]`, bare] : [bare]
}

// An empty value falls back to the default rather than meaning "allow nothing". That reading is
// forced by `.env.example`, where every optional key is listed with an empty value: an operator who
// copies it and fills in the keys they care about must not silently 403 their own MCP endpoint. It
// costs nothing on the origins side, where the default IS "allow nothing".
function list(raw: string | undefined): string[] | undefined {
  const parts = (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '')
  return parts.length > 0 ? parts : undefined
}

export function resolveMcpAccessPolicy(env: NodeJS.ProcessEnv = process.env): McpAccessPolicy {
  const hosts = list(env[MCP_ALLOWED_HOSTS_ENV])
  return {
    allowedHosts: hosts ? hosts.map(parseHostPattern) : defaultHosts(env),
    allowedOrigins: list(env[MCP_ALLOWED_ORIGINS_ENV]) ?? [],
  }
}

export function describePolicy(policy: McpAccessPolicy): string {
  const hosts = policy.allowedHosts.map((h) => (h.port ? `${h.name}:${h.port}` : h.name))
  // The FOLDED origins, not the operator's literal text: this line is the one artefact anybody has
  // when debugging a 403, so it has to say what is actually admitted. An operator who wrote
  // `https://UI.Example.Internal` is told `https://ui.example.internal` — which is also the only thing a
  // browser will ever send, and therefore the string worth comparing against.
  const admitted = admittedOrigins(policy.allowedOrigins)
  const origins = admitted.length > 0 ? admitted.join(', ') : 'none'
  return (
    `MCP access control: Host must be one of [${hosts.join(', ')}] ` +
    `(${MCP_ALLOWED_HOSTS_ENV}); browser origins allowed: ${origins} (${MCP_ALLOWED_ORIGINS_ENV}).`
  )
}

export function logMcpAccessPolicy(policy: McpAccessPolicy): void {
  // Said out loud once at boot, not once per refusal: an unauthenticated endpoint that logs a line
  // per rejected probe is a log-flood vector, while an operator whose client suddenly gets 403 needs
  // exactly one line telling them which list to widen.
  logger.log(describePolicy(policy))
}

// What the SDK transport is given (`allowedHosts` / `allowedOrigins` /
// `enableDnsRebindingProtection`, webStandardStreamableHttp.d.ts:84,90,96). It is a SECOND check
// behind the middleware, deliberately fed from the SAME policy object.
//
// **Where the invariant is mechanised, and where it stops.**
//
// Mechanised: both lists below are the enumerations above — `admittedHostHeaders` and
// `admittedOrigins`, the same arrays `hostAllowed`/`originAllowed` decide against. Because the SDK's
// operation is `includes` over the array it is given, and the guard's origin check IS that operation,
// the two layers cannot disagree about an origin at all; on the host axis the guard runs a pattern
// match instead, and `mcp-access.spec.ts`'s "one corpus, both layers" measures the two decisions
// against each other — and against the SDK for real, over a corpus that includes mixed case, both
// IPv6 spellings, a portless entry and a port mismatch. That test, not this comment, is the pin.
//
// Stops at `host:*`. The SDK compares the whole Host header verbatim and has no wildcard, so a list
// carrying one entry the policy wrote as `host:*` would make the SDK STRICTER than the guard — it
// would 403 a request the policy admits. There the host list is withheld entirely, which leaves the
// SDK checking no host at all: LOOSER, which the invariant permits, but it does mean a `host:*`
// deployment has ONE host check, the guard, and must not be assembled without `configureApp`.
//
// The SDK's own typings mark these `@deprecated` in favour of "external middleware" — which is what
// the guard below is. They are set anyway (human ruling, 2026-08-04) because two independent checks
// on an unauthenticated endpoint are worth more than one, and because the transport is reachable
// from anything that constructs it, guard or no guard.
export function sdkRebindingOptions(policy: McpAccessPolicy): {
  allowedHosts?: string[]
  allowedOrigins?: string[]
  enableDnsRebindingProtection: boolean
} {
  const allowedHosts = admittedHostHeaders(policy.allowedHosts)
  // Same "empty list is worse than no list" rule as `admittedHostHeaders`: the SDK skips a list it is
  // given empty, so passing one would turn `enableDnsRebindingProtection` into a flag that is on and
  // checking nothing — protection claimed in the constructor and not applied at the request.
  const origins = admittedOrigins(policy.allowedOrigins)
  const allowedOrigins = origins.length > 0 ? origins : undefined
  return {
    ...(allowedHosts ? { allowedHosts } : {}),
    ...(allowedOrigins ? { allowedOrigins } : {}),
    // The SDK skips whichever list is absent, so this is only ever as strong as what is passed.
    enableDnsRebindingProtection: allowedHosts !== undefined || allowedOrigins !== undefined,
  }
}

// Express routing is case-insensitive by default (`case sensitive routing` is off), so `/API/mcp`
// reaches the same controller as `/api/mcp`. A case-sensitive path test here would be a bypass of
// the whole file, spelled in capitals.
function onMcpRoute(path: string, route: string): boolean {
  const p = path.toLowerCase()
  const r = route.toLowerCase()
  // Trailing slashes are equivalent too (`strict routing` is off).
  return p === r || p === `${r}/` || p.startsWith(`${r}/`)
}

// Never echoes the offending Host or Origin: it is client-supplied text on an unauthenticated
// endpoint, and the status is what a client acts on. `describePolicy` at boot is where an operator
// learns the list.
function refuse(res: Response): void {
  res.status(403).json({
    jsonrpc: '2.0',
    error: {
      code: -32002,
      message:
        'This MCP endpoint refuses the request: its Host or Origin is not allowed. ' +
        `See ${MCP_ALLOWED_HOSTS_ENV} / ${MCP_ALLOWED_ORIGINS_ENV}.`,
    },
    id: null,
  })
}

const PREFLIGHT_HEADERS =
  'content-type, accept, mcp-session-id, mcp-protocol-version, last-event-id'
const PREFLIGHT_METHODS = 'GET, POST, DELETE, OPTIONS'

// Install BEFORE `app.enableCors()`. It refuses a disallowed Host or Origin outright, and answers
// this route's preflight itself so the global permissive CORS never gets to.
export function mcpAccessGuard(route: string, policy: McpAccessPolicy): RequestHandler {
  return (req, res, next) => {
    if (!onMcpRoute(req.path, route)) return next()

    if (!hostAllowed(req.headers.host, policy.allowedHosts)) return refuse(res)

    const origin = req.headers.origin
    const fromBrowser = typeof origin === 'string' && origin !== ''
    if (fromBrowser && !originAllowed(origin, policy.allowedOrigins)) return refuse(res)

    if (req.method === 'OPTIONS') {
      // Answered here, and only for an origin already admitted above. Ending the preflight is what
      // stops `cors()` answering it with `ACAO: *`.
      if (fromBrowser) {
        res.setHeader('Access-Control-Allow-Origin', origin)
        res.vary('Origin')
        res.setHeader('Access-Control-Allow-Methods', PREFLIGHT_METHODS)
        res.setHeader('Access-Control-Allow-Headers', PREFLIGHT_HEADERS)
        res.setHeader('Access-Control-Max-Age', '600')
      }
      res.status(204).end()
      return
    }

    next()
  }
}

// Install AFTER `app.enableCors()`. The global CORS has by then written `Access-Control-Allow-Origin:
// *` onto this route's response as well; nothing has been flushed yet, so it can still be taken back.
//
// Strictly speaking the guard above already makes that header inert — a disallowed origin never gets
// a response at all — but leaving `ACAO: *` on an unauthenticated knowledge endpoint asks every
// future reader to re-derive that argument. It is also load-bearing for the allowed-origin case:
// `cors()` sets no `Access-Control-Expose-Headers`, so a browser client could not read the
// `mcp-session-id` header the handshake hands back, and the session would be unusable.
export function mcpCorsScrub(route: string, policy: McpAccessPolicy): RequestHandler {
  return (req, res, next) => {
    if (!onMcpRoute(req.path, route)) return next()
    res.removeHeader('Access-Control-Allow-Origin')
    const origin = req.headers.origin
    if (
      typeof origin === 'string' &&
      origin !== '' &&
      originAllowed(origin, policy.allowedOrigins)
    ) {
      res.setHeader('Access-Control-Allow-Origin', origin)
      res.vary('Origin')
      res.setHeader('Access-Control-Expose-Headers', 'mcp-session-id')
    }
    next()
  }
}
