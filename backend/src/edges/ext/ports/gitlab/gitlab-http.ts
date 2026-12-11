import type {
  GitLabHttpClient,
  GitLabQuery,
  GitLabRawResponse,
} from '../../../../core/gitlab/gitlab-http-client'
import { mask } from '../mask'
import type { RawResponse } from '../types'

// One GitLab REST exchange as the ports read it: the status is returned, never thrown, so each port
// decides what a 404 / 409 / 422 means for its own contract.
export interface Http {
  status: number
  json: unknown
  text: string
  retryAfterS?: number
  headers: Headers | undefined
}

export async function gitlabHttp(
  client: GitLabHttpClient,
  method: string,
  path: string,
  signal: AbortSignal,
  opts: { query?: GitLabQuery; body?: unknown } = {},
): Promise<Http> {
  const res: GitLabRawResponse = await client.request(method, path, { ...opts, signal })
  let json: unknown = null
  try {
    json = res.text ? JSON.parse(res.text) : null
  } catch {
    json = null
  }
  const ra = res.headers?.get?.('retry-after')
  return {
    status: res.status,
    json,
    text: res.text,
    ...(ra && /^\d+$/.test(ra) ? { retryAfterS: Number(ra) } : {}),
    headers: res.headers,
  }
}

export function ok(h: Http): boolean {
  return h.status >= 200 && h.status < 300
}

export function fail(h: Http): RawResponse<never> {
  return {
    ok: false,
    status: h.status,
    error: refusalReason(h.status, h.text),
    ...(h.retryAfterS !== undefined ? { retryAfterS: h.retryAfterS } : {}),
  }
}

// GitLab's reason for a refusal as a person can read it (old real-gitlab port `refusalReason`).
export function refusalReason(status: number, body: string): string {
  let reason = body.trim()
  try {
    const parsed = JSON.parse(body) as { message?: unknown; error?: unknown }
    const message = parsed.message ?? parsed.error
    if (typeof message === 'string') reason = message
    else if (Array.isArray(message)) reason = message.map(String).join('; ')
    else if (message && typeof message === 'object') {
      reason = Object.entries(message)
        .map(([field, why]) => `${field}: ${Array.isArray(why) ? why.join(', ') : String(why)}`)
        .join('; ')
    }
  } catch {
    // not JSON: the body as it came
  }
  reason = mask(reason.trim())
  if (!reason) return `HTTP ${status}`
  return reason.length > 300 ? `${reason.slice(0, 300)}…` : reason
}
