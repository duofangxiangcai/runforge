import { Logger, type INestApplication } from '@nestjs/common'
import cookieParser from 'cookie-parser'
import {
  boundedBodyReader,
  type BoundedBodyMiddleware,
  type ParsedRequest,
} from './core/http/bounded-body'
import {
  GATEWAY_CHAT_COMPLETIONS,
  GATEWAY_COUNT_TOKENS,
  GATEWAY_MESSAGES,
  MODEL_GATEWAY_MAX_BYTES,
  MODEL_GATEWAY_ROUTE,
} from './core/ai-provider'
import { MODEL_BRIDGE_COMPLETIONS, MODEL_BRIDGE_ROUTE } from './core/model-bridge/model-bridge'
import {
  logMcpAccessPolicy,
  mcpAccessGuard,
  mcpCorsScrub,
  resolveMcpAccessPolicy,
} from './gateway/mcp/mcp-access'
import { MCP_ROUTE } from './gateway/mcp/mcp.controller'
import { mgwAliasBody } from './runtime/mgw/alias.controller'
import { KB_EVENTS_ROUTE, WIKI_EVENT_ROUTE } from './kb-api/kb-events.controller'

// Every route is served under this prefix; the frontend dev server proxies `/api` here. It is
// exported rather than spelled out at the one call site because the in-Pod runner builds its upload
// URLs from the same knowledge (runner/steps.ts `uploadPaths`), and a route pinning test asserts the
// two agree against the REAL routing metadata: change either side alone and the Pod uploads into a
// 404 while both files' own tests stay green.
export const GLOBAL_PREFIX = 'api'

// THE HOLE THIS CLOSES: the wiki webhook of D7 was served under Nest's undeclared 100 KB json
// limit, and a GitLab `wiki_page` delivery carries the page CONTENT. A delivery for a large page
// was therefore refused with a 413 before the receiver ever ran, defeated by the one field that
// receiver deliberately never reads: it takes the slug, the action, the project path and the commit
// message, and reads the landed page from the store instead (`kb-api/kb-events.controller.ts`'s
// `parseWikiPageEvent`, and the note above it about the payload it never reads). A refused delivery
// is not a degraded report, it is no report at all: the re-index and the two cache invalidations of
// "a wiki event re-indexes the store" (know-knowledge-and-context-architecture.md:651-656) silently
// do not happen, and the bypass check never sees the edit. The event is the only sight this side
// has of a raw edit, since "No continuous integration runs on a wiki" (`:643`), so it is the
// largest pages, the ones most worth checking, that fell through.
//
// Scoped to one method plus one path. The reader itself is `core/http/bounded-body.ts`, shared with
// the attempt result reader in `harness/artifact/artifact-body.ts`, and that module states why the
// scoping matters (`app.useBodyParser('json', ...)` is GLOBAL) and why the reader is hand-written
// rather than `express.json({ limit })`. Everything else keeps the 100 KB default, and
// `bootstrap.spec.ts` holds an ordinary route that proves it.
//
// The path lives HERE and not in a `kb/` module, for a reason that survives a refactor: it is built
// from `GLOBAL_PREFIX` above, so a module owning it would have to import this file while this file
// imports the reader. Under CommonJS that cycle resolves `GLOBAL_PREFIX` to `undefined` at module
// load, and every test would agree with the broken value because every test composes the same
// constant. Only the neutral state machine moved out; the route stayed.
const WIKI_EVENT_PATH = `/${GLOBAL_PREFIX}/${KB_EVENTS_ROUTE}/${WIKI_EVENT_ROUTE}`

// One megabyte, ten times the framework default, and the number is a deliberate ceiling rather than a
// way of getting the limit out of the way. Above it: the only unbounded field on the payload is the
// page content, and a wiki page a person wrote in a browser editor is orders of magnitude below this;
// the four fields actually read are a few hundred bytes. Below it: this parser runs BEFORE the
// controller and therefore before the shared-secret check, so an unauthenticated caller is what
// decides how much this process buffers. A megabyte per in-flight delivery is a bounded loss, no limit
// at all would be a free memory lever on a route whose answer to that caller is a 401.
export const WIKI_EVENT_MAX_BYTES = 1024 * 1024

// Only what body-parser itself would claim, so a delivery with another content type keeps whatever
// Nest's own parsers make of it instead of being answered by a reader written for JSON.
const JSON_CONTENT_TYPE = /^application\/(?:[\w.+-]+\+)?json\s*(?:;|$)/i

// The path only, so a delivery carrying a query string or a trailing slash is the same route. Nest's
// own matching accepts both, and a reader that did not would leave exactly those requests on the
// 100 KB limit, i.e. reintroduce the hole for one shape of URL. Folded to lower case for the same
// reason (and as `mcp-access.ts`'s `onMcpRoute` does): Express matches routes case-insensitively, so
// a mixed-case spelling reaches the controller and has to reach this reader too.
function isPath(url: string | undefined, route: string): boolean {
  const path = (url ?? '').split(/[?#]/, 1)[0].toLowerCase()
  const want = route.toLowerCase()
  return path === want || path === `${want}/`
}

// The readers below parse raw bytes. A delivery with a `Content-Encoding` (gzip, deflate, br) is left
// to Nest's own parser, which inflates it; claimed here it would be misread as a payload naming
// nothing. `identity` is no encoding at all.
function isEncoded(request: ParsedRequest): boolean {
  const encoding = request.headers['content-encoding']
  return typeof encoding === 'string' && encoding.trim() !== '' && encoding.trim() !== 'identity'
}
const isWikiEventPath = (url: string | undefined): boolean => isPath(url, WIKI_EVENT_PATH)

// THE HOLE THIS CLOSES (the second one, and it is a maintenance hole rather than a runtime one):
// what stood here was a near line-for-line copy of `artifactResultBody`, down to the byte cap, the
// 413 document and the parsed-body handshake, and it cited its twin by line number twice instead of
// importing it. The state machine now lives once, in `core/http/bounded-body.ts`; this function is
// only the four things that are actually this endpoint's own.
export function wikiEventBody(maxBytes: number = WIKI_EVENT_MAX_BYTES): BoundedBodyMiddleware {
  return boundedBodyReader({
    // The name the hand-written function had, kept so this route is still identifiable by name in an
    // Express middleware stack and in a trace through it.
    label: 'wikiEventBodyReader',
    maxBytes,
    message: `wiki event payload exceeds ${maxBytes} bytes`,
    matches: (request) =>
      request.method === 'POST' &&
      isWikiEventPath(request.url) &&
      !isEncoded(request) &&
      JSON_CONTENT_TYPE.test(request.headers['content-type'] ?? ''),
    decode: readJson,
  })
}

// The model bridge's completions route (`core/model-bridge`). One panel lane's prompt is the artifact
// with its material, 150 KB on a one-spec ticket (ticket 131, 2026-10-12), so the 100 KB default
// refused every lane with a 413. The wiki route's reasoning holds here too: one path only, and a
// ceiling rather than no limit, because this reader runs before the bridge's bearer check. Four
// megabytes leaves a planning round with its repository material room and bounds what an
// unauthenticated caller can make this process buffer.
export const MODEL_BRIDGE_MAX_BYTES = 4 * 1024 * 1024
const MODEL_BRIDGE_PATH = `/${GLOBAL_PREFIX}/${MODEL_BRIDGE_ROUTE}/${MODEL_BRIDGE_COMPLETIONS}`

export function modelBridgeBody(maxBytes: number = MODEL_BRIDGE_MAX_BYTES): BoundedBodyMiddleware {
  return boundedBodyReader({
    label: 'modelBridgeBodyReader',
    maxBytes,
    message: `model bridge request exceeds ${maxBytes} bytes`,
    matches: (request) =>
      request.method === 'POST' &&
      isPath(request.url, MODEL_BRIDGE_PATH) &&
      !isEncoded(request) &&
      JSON_CONTENT_TYPE.test(request.headers['content-type'] ?? ''),
    decode: readJson,
  })
}

// The model gateway's pass-through routes (`core/ai-provider`, design P§3.2): a claude-code turn
// carries the whole conversation, so 8 MiB, twice the bridge's. Still a ceiling: this reader runs
// before the controller's token check, so it bounds what an unauthenticated caller can make the
// process buffer.
const GATEWAY_PATHS = [GATEWAY_CHAT_COMPLETIONS, GATEWAY_MESSAGES, GATEWAY_COUNT_TOKENS].map(
  (p) => `/${GLOBAL_PREFIX}/${MODEL_GATEWAY_ROUTE}/${p}`,
)

export function modelGatewayBody(
  maxBytes: number = MODEL_GATEWAY_MAX_BYTES,
): BoundedBodyMiddleware {
  return boundedBodyReader({
    label: 'modelGatewayBodyReader',
    maxBytes,
    message: `model gateway request exceeds ${maxBytes} bytes`,
    matches: (request) =>
      request.method === 'POST' &&
      GATEWAY_PATHS.some((p) => isPath(request.url, p)) &&
      !isEncoded(request) &&
      JSON_CONTENT_TYPE.test(request.headers['content-type'] ?? ''),
    decode: readJson,
  })
}

// An advisor run's Pod (`advisors/runtime/pod`): Claude Code resends the whole conversation, file
// reads included, on every turn, and its MCP calls go to the same prefix. So the gateway's ceiling,
// for the same reason: this reader runs before the controller's bearer check.
const ADVISOR_POD_PATH = new RegExp(
  `^/${GLOBAL_PREFIX}/advisors/llm/\\d+/(?:v1/messages|mcp)/?$`,
  'i',
)

export function advisorPodBody(maxBytes: number = MODEL_GATEWAY_MAX_BYTES): BoundedBodyMiddleware {
  return boundedBodyReader({
    label: 'advisorPodBodyReader',
    maxBytes,
    message: `advisor run request exceeds ${maxBytes} bytes`,
    matches: (request) =>
      request.method === 'POST' &&
      ADVISOR_POD_PATH.test((request.url ?? '').split(/[?#]/, 1)[0]) &&
      !isEncoded(request) &&
      JSON_CONTENT_TYPE.test(request.headers['content-type'] ?? ''),
    decode: readJson,
  })
}

const BODY_LOGGER = new Logger('BoundedJsonBody')

// An unreadable body becomes an EMPTY one rather than a 413-style refusal from here, and that is
// the deliberate half: the controller's shared-secret check has to stay the first thing that
// answers, and this reader cannot verify a secret without owning a second copy of that check. A
// body this side could not read names no page, which is precisely the case the controller's own 400
// exists for (`kb-events.controller.ts`'s `wiki` route, the "no page is named" 400), and an
// unauthenticated sender still hears 401 and nothing about the parse. The empty object also matches
// what body-parser does with a zero-length body. The parse failure is logged, so a malformed delivery
// stays distinguishable from an empty one for whoever debugs a misconfigured hook.
function readJson(text: string): unknown {
  if (!text) {
    return {}
  }
  try {
    return JSON.parse(text)
  } catch {
    // Length only: V8's SyntaxError message quotes the body, and the body is the sender's content.
    BODY_LOGGER.warn(`unparseable JSON body (${text.length} chars) read as empty`)
    return {}
  }
}

// FIX ROUND FINAL / items 3 and 4. The HTTP wiring lives here, not inline in `main.ts`, for one
// reason: `main.ts` ends in a top-level `void bootstrap()`, so importing it starts a server;
// nothing in it can be tested, and until now nothing in it was. That is the same trap `runner/
// main.ts` was emptied out for in an earlier round. A test can now stand up a real Nest application,
// apply exactly this function, and make real requests against it.
//
// Order matters and is the point of the function: `app.use()` middleware is attached to the Express
// instance immediately, whereas Nest registers its own body parsers during `init()` (i.e. at
// `listen()`). The artifact, wiki event and model bridge readers therefore run first and each claims
// the single route it cares about, leaving Nest's 100 KB json parser in place for everything else.
export function configureApp(app: INestApplication): void {
  app.use(cookieParser())
  app.use(wikiEventBody())
  app.use(modelBridgeBody())
  app.use(modelGatewayBody())
  app.use(advisorPodBody())
  app.use(mgwAliasBody())
  app.setGlobalPrefix(GLOBAL_PREFIX)

  // `/api/mcp` is the one route on this app that needs NO credentials (§6: unauthenticated for now),
  // which is exactly the condition under which `enableCors()`'s default `Access-Control-Allow-Origin:
  // *` stops being inert; every other route is protected in practice by needing a cookie, and `*` is
  // the mode in which a browser refuses to send one. Measured before this guard existed: a page at
  // https://evil.example completed the handshake and read a tool result body.
  //
  // The two halves straddle `enableCors()` and the order is the whole point:
  //   * the GUARD runs first, so it refuses a disallowed Host/Origin before the transport is reached
  //     and answers this route's preflight itself, `cors()` never gets to say `*` to it;
  //   * the SCRUB runs last, so the `ACAO: *` `cors()` writes onto this route's actual responses is
  //     taken back before anything is flushed, and an admitted origin gets the exact-origin plus the
  //     `Access-Control-Expose-Headers: mcp-session-id` a browser client would need.
  // `enableCors()` itself is untouched, so no other route's CORS changes.
  const mcpAccess = resolveMcpAccessPolicy()
  logMcpAccessPolicy(mcpAccess)
  const mcpRoute = `/${GLOBAL_PREFIX}/${MCP_ROUTE}`
  app.use(mcpAccessGuard(mcpRoute, mcpAccess))
  app.enableCors()
  app.use(mcpCorsScrub(mcpRoute, mcpAccess))
}

// Process lifecycle, kept apart from `configureApp` because the HTTP wiring above is applied by many
// tests to throwaway apps, and each app with shutdown hooks subscribes to the process signals.
//
// Without the hooks a SIGTERM (a Pod being stopped, a rollout) ends the process without running any
// `onModuleDestroy`/`onApplicationShutdown`, so intervals, pools and spawned children are never
// released. With them, Nest closes the application first and then re-raises the signal. Only the two
// stop signals are trapped: with no list Nest would also shut down on SIGHUP, SIGUSR2 and the rest.
export function configureLifecycle(app: INestApplication): void {
  app.enableShutdownHooks(['SIGTERM', 'SIGINT'])
}
