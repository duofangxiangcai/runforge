import { useAuthStore } from '@/stores/auth'
import { ApiError } from './ApiError'
import { newRequestId } from '@/logs/requestId'
import { reportApiError } from '@/logs/errorReporter'

// The central authenticated fetch. It carries the session token the auth store holds (the same one
// `demoToken()` hands the per-feature clients), sends JSON, and turns every failure into an
// `ApiError`. It does not obtain, store or refresh tokens, and it does not sign anyone out: the
// 401 hook in `auth/unauthorizedHook.ts` wraps `window.fetch` and still sees every response.

export interface ApiFetchOptions {
  method?: string
  // An object, array or primitive is sent as JSON; a string, FormData, Blob or URLSearchParams as is.
  body?: unknown
  headers?: Record<string, string>
  // Appended as a query string; undefined, null and '' values are left out.
  query?: Record<string, string | number | boolean | null | undefined>
  signal?: AbortSignal
  // Client timeout in ms, combined with `signal`. Default 0 (none): many POSTs await model work or
  // other slow server steps and must not abort in the browser while the server still completes.
  // Polling paths opt in (30 s).
  timeoutMs?: number
  // Overrides the default accessor (the auth store's token); tests and not-yet-migrated callers.
  token?: () => string | null
  // 'json' (default) parses the body, with an empty body (204) giving null; 'text' returns the raw
  // text; 'response' returns the Response itself for the caller to stream.
  parse?: 'json' | 'text' | 'response'
  // What `ApiError.message` of a failed answer says. 'body' (default) is the server's Nest sentence
  // when there is one; 'status' is always "<status> <statusText>" (the wording of the callers that
  // never read the body). `messages` and `body` carry the server's reasons either way.
  errorText?: 'body' | 'status'
}

function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal | undefined {
  if (ms <= 0) return signal
  const timeout = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

function defaultToken(): string | null {
  return useAuthStore().token ?? null
}

function withQuery(path: string, query: ApiFetchOptions['query']): string {
  if (!query) return path
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== '') p.set(k, String(v))
  }
  const s = p.toString()
  if (!s) return path
  return `${path}${path.includes('?') ? '&' : '?'}${s}`
}

function isRawBody(body: unknown): boolean {
  return (
    typeof body === 'string' ||
    body instanceof FormData ||
    body instanceof Blob ||
    body instanceof URLSearchParams ||
    body instanceof ArrayBuffer
  )
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false }
  }
}

// The sentence and the reason list of a failed answer. Nest answers `{ statusCode, message, error }`
// with `message` a string or a list of strings; anything else falls back to the status line.
function describe(
  res: Response,
  body: unknown,
): { message: string; messages: string[]; code: string | null } {
  const statusLine = `${res.status} ${res.statusText}`.trim()
  let messages: string[] = []
  let code: string | null = null
  if (typeof body === 'object' && body !== null) {
    const b = body as { message?: unknown; code?: unknown }
    if (typeof b.message === 'string' && b.message) messages = [b.message]
    else if (Array.isArray(b.message) && b.message.length > 0) messages = b.message.map(String)
    if (typeof b.code === 'string') code = b.code
  }
  if (messages.length === 0) messages = [statusLine]
  return { message: messages.join('; '), messages, code }
}

// A client bound to one base path: `apiAt('/api/x', { token })('/y', init)` fetches `/api/x/y`.
// `init` wins over `defaults` key by key.
export function apiAt(
  base: string,
  defaults: ApiFetchOptions = {},
): <T>(path: string, init?: ApiFetchOptions) => Promise<T> {
  return (path, init) => apiFetch(base + path, { ...defaults, ...init })
}

// The fetch init: JSON body unless raw, bearer token when present, request id, then caller headers.
function requestInit(
  options: ApiFetchOptions,
  timeoutMs: number,
  auth: string | null,
  requestId: string,
): RequestInit {
  const { method, body, headers, signal } = options
  const raw = body !== undefined && isRawBody(body)
  return {
    method,
    signal: withTimeout(signal, timeoutMs),
    headers: {
      ...(body !== undefined && !raw ? { 'Content-Type': 'application/json' } : {}),
      ...(auth ? { Authorization: `Bearer ${auth}` } : {}),
      'x-request-id': requestId,
      ...headers,
    },
    ...(body === undefined ? {} : { body: raw ? (body as BodyInit) : JSON.stringify(body) }),
  }
}

// A fetch that threw: an abort stays quiet, any other failure is reported as a network error.
function networkError(cause: unknown, requestId: string): ApiError {
  const raw = (cause as { message?: unknown } | null)?.message
  const message = typeof raw === 'string' && raw ? raw : 'network error'
  const aborted = (cause as { name?: unknown } | null)?.name === 'AbortError'
  const err = new ApiError({ kind: aborted ? 'aborted' : 'network', status: 0, message, cause })
  if (!aborted) reportApiError(err, requestId)
  return err
}

// A non-2xx answer, reported and turned into an ApiError.
async function httpError(
  res: Response,
  errorText: 'body' | 'status',
  requestId: string,
): Promise<ApiError> {
  const text = await res.text().catch(() => '')
  const parsed = text ? parseJson(text) : { ok: false as const }
  const errBody = parsed.ok ? parsed.value : text || null
  const { message, messages, code } = describe(res, errBody)
  const err = new ApiError({
    kind: res.status === 401 ? 'auth' : 'http',
    status: res.status,
    message: errorText === 'status' ? `${res.status} ${res.statusText}` : message,
    messages,
    code,
    body: errBody,
  })
  reportApiError(err, requestId)
  return err
}

// A 2xx answer read the way the caller asked for.
async function readOk<T>(res: Response, parse: 'json' | 'text' | 'response'): Promise<T> {
  if (parse === 'response') return res as T
  const text = await res.text()
  if (parse === 'text') return text as T
  if (!text) return null as T
  const parsed = parseJson(text)
  if (!parsed.ok) {
    // A 2xx that is not JSON means something in front of the API answered instead of it.
    throw new ApiError({
      kind: 'parse',
      status: res.status,
      message: `${res.status} ${res.statusText}: the answer was not JSON`.trim(),
      body: text,
    })
  }
  return parsed.value as T
}

export async function apiFetch<T>(path: string, options: ApiFetchOptions = {}): Promise<T> {
  const { query, timeoutMs = 0, token, parse = 'json', errorText = 'body' } = options
  const auth = (token ?? defaultToken)()
  const requestId = newRequestId()
  const init = requestInit(options, timeoutMs, auth, requestId)

  let res: Response
  try {
    res = await fetch(withQuery(path, query), init)
  } catch (cause) {
    throw networkError(cause, requestId)
  }

  if (!res.ok) throw await httpError(res, errorText, requestId)
  return readOk<T>(res, parse)
}
