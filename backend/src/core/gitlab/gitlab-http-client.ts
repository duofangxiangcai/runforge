// The shared GitLab REST v4 client: base URL, token auth (`PRIVATE-TOKEN` for a personal access
// token, `Authorization: Bearer` for an OAuth access token), JSON in and out, one error shape,
// and `paginate()` that follows GitLab's own pagination headers instead of reading only page one.
// Paths are relative to `/api/v4` (for example `/projects/12/merge_requests`); `graphql()` posts to
// `/api/graphql` with the same token, timeout and rules.

import { Logger } from '@nestjs/common'
import { normalizeGitLabBaseUrl } from './gitlab-base-url'

export type GitLabFetch = (url: string, init?: RequestInit) => Promise<Response>
export type GitLabQuery = Record<string, string | number | boolean | undefined>

export const GITLAB_DEFAULT_PER_PAGE = 100 // GitLab's maximum
export const GITLAB_DEFAULT_MAX_PAGES = 50 // 5000 items at the default page size

// How GitLab is to read a token: 'private' sends `PRIVATE-TOKEN` (a PAT), 'bearer' sends
// `Authorization: Bearer` (an OAuth access token).
export type GitLabTokenKind = 'private' | 'bearer'

export interface GitLabHttpClientOptions {
  baseUrl: string
  token: string
  // How GitLab is to read `token`: 'private' (default) sends `PRIVATE-TOKEN`, 'bearer' sends
  // `Authorization: Bearer`. An OAuth access token needs 'bearer'.
  tokenKind?: GitLabTokenKind
  fetchFn?: GitLabFetch
  perPage?: number
  maxPages?: number
  // Per-attempt cap on request + body read. Default 30 s; a per-call `timeoutMs` overrides it.
  timeoutMs?: number
  // Base of the jittered exponential backoff between retries of an idempotent GET. Default 500 ms.
  retryBaseMs?: number
  // Tries per GET (429/5xx). Default 3. EXT's outbound wrapper passes 1: it owns the retry policy,
  // the per-subject retry budget and the breaker, so a second retry layer here would multiply tries.
  maxAttempts?: number
}

export const GITLAB_DEFAULT_TIMEOUT_MS = 30_000
const MAX_ATTEMPTS = 3
// Bounds one wait (also when Retry-After asks for more) so three tries stay within about 20 s of waiting.
const MAX_RETRY_WAIT_MS = 10_000

// Retry-After is delta-seconds or an HTTP date; anything else is "not given".
function retryAfterMs(res: { headers?: Headers }): number | undefined {
  const raw = res.headers?.get('retry-after')?.trim()
  if (!raw) return undefined
  if (/^\d+$/.test(raw)) return Number(raw) * 1000
  const at = Date.parse(raw)
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now())
}

// Status, method and path are public; the response body is kept (bounded) because GitLab puts the
// reason a human needs in it. The token never appears in the message.
export class GitLabHttpError extends Error {
  constructor(
    readonly status: number,
    readonly method: string,
    readonly path: string,
    readonly detail: string,
  ) {
    super(`GitLab ${method} ${path} -> ${status}${detail ? `: ${detail}` : ''}`)
    this.name = 'GitLabHttpError'
  }
}

export interface GitLabRawResponse {
  status: number
  ok: boolean
  // May be undefined for the minimal fetch stand-ins specs hand in.
  headers: Headers
  text: string
}

// A GraphQL answer: what GitLab could resolve, and its `errors` beside it. A field the token may not
// see is `null` without an error (GitLab's documented authorization behaviour for queries).
export interface GitLabGraphQlBody<T> {
  data?: T | null
  errors?: { message?: unknown }[]
}

export interface PaginateResult<T> {
  items: T[]
  // True when the page cap stopped the walk while GitLab still announced a next page.
  truncated: boolean
}

const DETAIL_LIMIT = 500
const logger = new Logger('GitLabHttpClient')

export class GitLabHttpClient {
  private readonly baseUrl: string
  private readonly authHeader: Record<string, string>
  private readonly fetchFn: GitLabFetch
  private readonly perPage: number
  private readonly maxPages: number
  private readonly timeoutMs: number
  private readonly retryBaseMs: number
  private readonly maxAttempts: number

  constructor(opts: GitLabHttpClientOptions) {
    const baseUrl = normalizeGitLabBaseUrl(opts.baseUrl)
    if (!baseUrl) throw new Error('GitLabHttpClient needs a base URL')
    this.baseUrl = baseUrl
    this.authHeader =
      opts.tokenKind === 'bearer'
        ? { Authorization: `Bearer ${opts.token}` }
        : { 'PRIVATE-TOKEN': opts.token }
    this.fetchFn = opts.fetchFn ?? ((url, init) => fetch(url, init))
    this.perPage = clampInt(opts.perPage, GITLAB_DEFAULT_PER_PAGE, 1, 100)
    this.maxPages = clampInt(opts.maxPages, GITLAB_DEFAULT_MAX_PAGES, 1, Number.MAX_SAFE_INTEGER)
    this.timeoutMs = clampInt(opts.timeoutMs, GITLAB_DEFAULT_TIMEOUT_MS, 1, Number.MAX_SAFE_INTEGER)
    this.retryBaseMs = clampInt(opts.retryBaseMs, 500, 0, Number.MAX_SAFE_INTEGER)
    this.maxAttempts = clampInt(opts.maxAttempts, MAX_ATTEMPTS, 1, 10)
  }

  async get<T>(path: string, query?: GitLabQuery): Promise<T> {
    return (await this.send<T>('GET', path, query)).data
  }

  // The response body as text, for endpoints that answer with a file rather than JSON
  // (`/repository/files/:path/raw`).
  async getText(path: string, query?: GitLabQuery): Promise<string> {
    return (await this.send<string>('GET', path, query, undefined, true)).data
  }

  async post<T>(path: string, body?: unknown, query?: GitLabQuery): Promise<T> {
    return (await this.send<T>('POST', path, query, body)).data
  }

  async put<T>(path: string, body?: unknown, query?: GitLabQuery): Promise<T> {
    return (await this.send<T>('PUT', path, query, body)).data
  }

  async delete<T = null>(path: string, query?: GitLabQuery): Promise<T> {
    return (await this.send<T>('DELETE', path, query)).data
  }

  // Every item of a list endpoint, page after page, until GitLab announces no next page or the page
  // cap is reached (the cap is logged, not thrown: a partial list beats none for the read paths).
  async paginate<T>(path: string, query?: GitLabQuery): Promise<T[]> {
    return (await this.paginateResult<T>(path, query)).items
  }

  // With `opts.signal`, every page request carries the caller's signal, so a cancel takes effect
  // on the page in flight rather than after the whole listing.
  async paginateResult<T>(
    path: string,
    query?: GitLabQuery,
    opts: { signal?: AbortSignal } = {},
  ): Promise<PaginateResult<T>> {
    const items: T[] = []
    let page = clampInt(typeof query?.page === 'number' ? query.page : undefined, 1, 1, Infinity)
    for (let fetched = 0; fetched < this.maxPages; fetched++) {
      const { data, headers } = await this.send<T[]>(
        'GET',
        path,
        { ...query, per_page: query?.per_page ?? this.perPage, page },
        undefined,
        false,
        opts.signal,
      )
      // A 200 that is not a list means the endpoint is not a list endpoint (or a proxy answered):
      // silently reading it as "no items" would hide that, so it is an error.
      if (!Array.isArray(data)) {
        throw new GitLabHttpError(200, 'GET', path, 'expected a JSON array in the response body')
      }
      items.push(...data)
      const next = nextPageOf(headers)
      // A next page that does not advance would loop forever; treat it as the end.
      if (next === undefined || next <= page) return { items, truncated: false }
      page = next
    }
    logger.warn(`GET ${path}: stopped at the ${this.maxPages}-page cap; the list is truncated`)
    return { items, truncated: true }
  }

  // The transport without the error mapping, for the callers whose own error semantics are part of
  // their contract (a 404 that means "absent", a 403 that means "no permission", a refusal that
  // carries its own type, truncation read off the headers). Same URL building, same auth header,
  // same no-redirect rule as every other method; the status is returned, never thrown.
  async request(
    method: string,
    path: string,
    opts: { query?: GitLabQuery; body?: unknown; signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<GitLabRawResponse> {
    return this.exchange(method, this.urlFor(path, opts.query), opts)
  }

  /**
   * One query against GitLab's GraphQL API, which is served at `/api/graphql`, beside REST rather
   * than under `/api/v4`. Same token and auth header as every REST call (GitLab's token finder reads
   * `PRIVATE-TOKEN` and `Authorization: Bearer` alike), same timeout, same no-redirect rule, one
   * attempt (a POST). A non-2xx answer, a redirect or a body that is not JSON throws a
   * `GitLabHttpError` with the path `/api/graphql`; GraphQL's own `errors` come back in the body,
   * where GitLab puts them next to whatever data it could resolve.
   */
  async graphql<T = unknown>(
    query: string,
    variables: Record<string, unknown> = {},
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<GitLabGraphQlBody<T>> {
    const path = '/api/graphql'
    const res = await this.exchange('POST', `${this.baseUrl}${path}`, {
      ...opts,
      body: { query, variables },
    })
    return parseResponse<GitLabGraphQlBody<T>>(res, 'POST', path, false)
  }

  // The transport shared by REST and GraphQL: auth header, timeout, retries of a GET, no redirects.
  private async exchange(
    method: string,
    url: string,
    opts: { body?: unknown; signal?: AbortSignal; timeoutMs?: number },
  ): Promise<GitLabRawResponse> {
    const headers: Record<string, string> = { ...this.authHeader }
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json'
    // Redirects are never followed: undici keeps a custom PRIVATE-TOKEN header on a cross-origin
    // redirect, so following one would hand the token to whatever host the Location names. The
    // `Authorization: Bearer` of an OAuth token is just as sensitive, and the rule holds for it too
    // rather than trusting fetch to strip it: whether a runtime drops `Authorization` on a
    // cross-origin hop is a version detail, and a same-host redirect to plain http keeps it anyway.
    const body = opts.body === undefined ? undefined : JSON.stringify(opts.body)
    // Only GET is idempotent here; a POST/PUT/DELETE that timed out may have been applied.
    const attempts = method === 'GET' ? this.maxAttempts : 1
    for (let attempt = 1; ; attempt++) {
      // One timeout per attempt, covering the body read too, combined with the caller's signal.
      const timeout = AbortSignal.timeout(opts.timeoutMs ?? this.timeoutMs)
      const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout
      const res = await this.fetchFn(url, { method, redirect: 'manual', headers, body, signal })
      const retryable = res.status === 429 || res.status >= 500
      if (retryable && attempt < attempts) {
        const backoff = this.retryBaseMs * 2 ** (attempt - 1) * (0.5 + Math.random() / 2)
        const wait = Math.min(retryAfterMs(res) ?? backoff, MAX_RETRY_WAIT_MS)
        await res.text?.().catch(() => undefined) // release the connection
        await sleep(wait, opts.signal)
        continue
      }
      const text = await bodyText(res, signal)
      return { status: res.status, ok: res.ok, headers: res.headers, text }
    }
  }

  private async send<T>(
    method: string,
    path: string,
    query?: GitLabQuery,
    body?: unknown,
    raw = false,
    signal?: AbortSignal,
  ): Promise<{ data: T; headers: Headers }> {
    const res = await this.request(method, path, { query, body, ...(signal ? { signal } : {}) })
    return { data: parseResponse<T>(res, method, path, raw), headers: res.headers }
  }

  private urlFor(path: string, query?: GitLabQuery): string {
    const qs = new URLSearchParams()
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) qs.set(key, String(value))
    }
    const suffix = qs.toString()
    const sep = path.includes('?') ? '&' : '?'
    const rel = path.startsWith('/') ? path : `/${path}`
    return `${this.baseUrl}/api/v4${rel}${suffix ? sep + suffix : ''}`
  }
}

// A response mapped to its data, or to the one error shape: a redirect, a non-2xx status, or a body
// that should be JSON and is not.
function parseResponse<T>(res: GitLabRawResponse, method: string, path: string, raw: boolean): T {
  if (res.status >= 300 && res.status < 400) {
    throw new GitLabHttpError(res.status, method, path, 'redirect not followed')
  }
  const text = res.text
  if (!res.ok) throw new GitLabHttpError(res.status, method, path, errorDetail(text))
  if (raw) return text as T
  if (!text) return null as T
  try {
    return JSON.parse(text) as T
  } catch {
    throw new GitLabHttpError(res.status, method, path, 'response body is not JSON')
  }
}

// GitLab sends `X-Next-Page` (empty on the last page). Large collections omit it and send only a
// `Link` header, so `rel="next"` is the fallback. Only the page number is taken from the Link URL;
// the request itself is rebuilt from the configured base URL, so the token never follows a host
// that GitLab (or a proxy) happened to name.
function nextPageOf(headers: Headers | undefined): number | undefined {
  // Minimal fetch stand-ins (tests, proxies) may carry no headers at all: that is "no next page".
  if (!headers) return undefined
  const header = headers.get('x-next-page')?.trim()
  if (header) return toPage(header)
  const link = headers.get('link')
  if (!link) return undefined
  // A URL may itself contain commas (labels=a,b), so match `<url>; rel="next"` as a unit rather than
  // splitting the header on commas; `rel` must be exactly `next` (not `nextfoo`).
  const re = /<([^>]+)>\s*;[^,<]*?\brel="?next"?(?=[\s;,]|$)/gi
  const url = re.exec(link)?.[1]
  if (!url) return undefined
  return toPage(new URL(url, 'http://placeholder.invalid').searchParams.get('page'))
}

function toPage(raw: string | null): number | undefined {
  const n = raw ? Number.parseInt(raw, 10) : Number.NaN
  return Number.isFinite(n) && n > 0 ? n : undefined
}

// GitLab's reason is in `message` (or `error`); a body that is not JSON falls back to the raw text.
function errorDetail(text: string): string {
  let detail = text
  try {
    const parsed: unknown = text ? JSON.parse(text) : null
    if (parsed && typeof parsed === 'object') {
      const o = parsed as { message?: unknown; error?: unknown }
      const reason = o.message ?? o.error
      if (reason !== undefined)
        detail = typeof reason === 'string' ? reason : JSON.stringify(reason)
    }
  } catch {
    // Not JSON: `detail` stays the raw text.
  }
  return detail.slice(0, DETAIL_LIMIT)
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

// The body as text. A real Response always has `text()`; the minimal fetch stand-ins that specs hand
// in only offer `json()`, and re-serialising that keeps one parse path for both.
async function bodyText(res: Response, signal: AbortSignal): Promise<string> {
  const read = typeof res.text === 'function' ? res.text() : res.json().then(JSON.stringify)
  // A fetch stand-in (or a stalled body) may ignore the signal: race it so the timeout still fires.
  return Promise.race([
    read,
    new Promise<never>((_, reject) => {
      const fail = () => reject(signal.reason)
      if (signal.aborted) fail()
      else signal.addEventListener('abort', fail, { once: true })
    }),
  ])
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    // An already-aborted signal never fires its listener, so reject up front.
    if (signal?.aborted) return reject(signal.reason)
    const t = setTimeout(resolve, ms)
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t)
        reject(signal.reason)
      },
      { once: true },
    )
  })
}
