import { httpOrigin } from '../secrets/http-origin'
import { parseEnvNumber } from '../util/env-number'
import { stripTrailingSlashes } from '../util/trailing-slash'
import { SlidingWindowRateLimiter, type RateLimiter } from './rate-limiter'

// The one gate between this process and an ERPNext site. Frappe Cloud throttles a site past about
// 60 requests a minute, and the limit is the site's, whoever asks. So one limiter per ERPNext origin
// is shared by every caller in this process: each person's credential, the global key, the KB reader,
// the OAuth flow and the settings page's connection test alike. Every way out to ERPNext goes
// through `throughLimiter` (HttpFrappeRestClient) or `frappeFetch` (everything that fetches itself).

const DEFAULT_REQUESTS_PER_MINUTE = 60
// How long a request may wait for a slot before it is refused unsent: a person clicking waits this
// long at most, rather than until a proxy gives up and the request still goes out later.
const MAX_WAIT_MS = 30_000
// What a 429 without a usable Retry-After holds the site for: one full window.
const DEFAULT_RETRY_AFTER_MS = 60_000

// ERPNEXT_MAX_REQUESTS_PER_MINUTE, read once per site when its limiter is built; 60 unless set to a
// whole number of at least 1. Lower it for a margin, or when several deployments share one site.
export function frappeRequestsPerMinute(env: NodeJS.ProcessEnv = process.env): number {
  return parseEnvNumber(env.ERPNEXT_MAX_REQUESTS_PER_MINUTE, DEFAULT_REQUESTS_PER_MINUTE, {
    integer: true,
    min: 1,
  })
}

const limiters = new Map<string, SlidingWindowRateLimiter>()

export function frappeRateLimiter(url: string): SlidingWindowRateLimiter {
  const origin = httpOrigin(url) ?? stripTrailingSlashes(url)
  let limiter = limiters.get(origin)
  if (!limiter) {
    limiter = new SlidingWindowRateLimiter(
      frappeRequestsPerMinute(),
      60_000,
      Date.now,
      undefined,
      MAX_WAIT_MS,
    )
    limiters.set(origin, limiter)
  }
  return limiter
}

// One request through a site's limiter: wait for a slot, send, and on a 429 hold the whole site for
// its Retry-After and send once more. A 429 means the request was turned away, not run, so sending
// it again is safe even for a write; a second 429 is handed back.
export async function throughLimiter(
  limiter: RateLimiter,
  send: () => Promise<Response>,
): Promise<Response> {
  await limiter.acquire()
  const first = await send()
  if (first.status !== 429) return first
  limiter.pause?.(retryAfterMs(first.headers.get('retry-after')))
  await limiter.acquire()
  return send()
}

// A fetch that goes through the limiter of the site it calls. For callers that talk to ERPNext with
// their own fetch rather than through HttpFrappeRestClient.
export function frappeFetch(
  fetchImpl: typeof fetch = fetch,
  limiterFor: (url: string) => RateLimiter = frappeRateLimiter,
): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) =>
    throughLimiter(limiterFor(urlOf(input)), () => fetchImpl(input, init))) as typeof fetch
}

function urlOf(input: string | URL | Request): string {
  if (typeof input === 'string') return input
  return input instanceof URL ? input.href : input.url
}

// Retry-After is seconds or an HTTP date (RFC 9110 §10.2.3).
function retryAfterMs(header: string | null): number {
  const value = header?.trim() ?? ''
  if (/^\d+$/.test(value)) return Number(value) * 1000
  const at = Date.parse(value)
  return Number.isNaN(at) ? DEFAULT_RETRY_AFTER_MS : Math.max(0, at - Date.now())
}
