import { Stream } from 'node:stream'

/** Keys whose value never reaches a log, at any depth the paths below cover. */
export const REDACTED_QUERY_KEYS = [
  'password',
  'token',
  'accessToken',
  'refreshToken',
  'secret',
  'clientSecret',
  'apiKey',
  'privateKey',
  'code',
  'apiSecret',
  'access_token',
  'refresh_token',
  'client_secret',
  'id_token',
]

/** `apiSecret` is the connector credential shape (connector-credentials/connector-credential.ts). */
const SECRET_KEYS = REDACTED_QUERY_KEYS.filter((k) => k !== 'code')

const HEADERS = ['authorization', 'cookie', 'set-cookie']

/**
 * fast-redact wildcards match exactly one segment, so each key is listed at the top level, one
 * level down and two levels down. Deeper nesting is not covered.
 */
export const REDACT_PATHS: string[] = [
  ...SECRET_KEYS.flatMap((k) => [k, `*.${k}`, `*.*.${k}`]),
  ...HEADERS.flatMap((h) => [`req.headers["${h}"]`, `res.headers["${h}"]`, `headers["${h}"]`]),
]

const CENSOR = '[Redacted]'

const QUERY_KEYS_LOWER = new Set(REDACTED_QUERY_KEYS.map((k) => k.toLowerCase()))
/** Key names (lower-cased) redacted at any depth; `code` is a query-only key. */
const DEEP_KEYS = new Set([...QUERY_KEYS_LOWER, ...HEADERS].filter((k) => k !== 'code'))
const OPAQUE: (abstract new (...args: never[]) => object)[] = [
  Stream,
  ArrayBuffer,
  Date,
  RegExp,
  Map,
  Set,
  WeakMap,
  WeakSet,
  Promise,
]
const MAX_DEPTH = 8
const MAX_NODES = 1000

/**
 * Copy of `value` with every sensitive key (case-insensitive, any depth) replaced by `[Redacted]`.
 * The input is not mutated; cycles are cut and the walk stops at depth 8 / 1000 nodes
 * (the remainder becomes `[Truncated]`).
 */
export function redactDeep<T>(value: T): T {
  const seen = new WeakSet<object>()
  let nodes = 0
  const walk = (v: unknown, depth: number): unknown => {
    if (v === null || typeof v !== 'object') return v
    // Streams (IncomingMessage, ServerResponse, sockets) and opaque built-ins stay as they are.
    if (OPAQUE.some((c) => v instanceof c) || ArrayBuffer.isView(v)) return v
    if (seen.has(v)) return '[Circular]'
    if (depth > MAX_DEPTH || ++nodes > MAX_NODES) return '[Truncated]'
    seen.add(v)
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1))
    if (v instanceof Error) {
      // message and stack are non-enumerable own props; keep them and the prototype for pino's err serializer
      const copy = Object.create(Object.getPrototypeOf(v))
      for (const k of Object.getOwnPropertyNames(v)) copy[k] = walkKey(k, (v as any)[k], depth)
      return copy
    }
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v)) out[k] = walkKey(k, x, depth)
    return out
  }
  const walkKey = (k: string, x: unknown, depth: number) =>
    DEEP_KEYS.has(k.toLowerCase()) ? CENSOR : walk(x, depth + 1)
  return walk(value, 0) as T
}

/** Masks the value of every sensitive query key in a request URL; the path is kept. */
export function redactUrl(url: string): string {
  const q = url.indexOf('?')
  if (q < 0) return url
  const query = url
    .slice(q + 1)
    .split('&')
    .map((pair) => {
      const eq = pair.indexOf('=')
      if (eq < 0) return pair
      let key = pair.slice(0, eq)
      try {
        key = decodeURIComponent(key)
      } catch {
        // keep the raw key
      }
      return QUERY_KEYS_LOWER.has(key.toLowerCase()) ? `${pair.slice(0, eq)}=${CENSOR}` : pair
    })
    .join('&')
  return `${url.slice(0, q)}?${query}`
}
