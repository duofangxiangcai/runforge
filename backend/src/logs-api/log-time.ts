// VictoriaLogs prints `_time` as RFC3339 with up to 9 fraction digits and trims trailing zeros
// (`10:00:00Z` < `10:00:00.5Z` < `10:00:00.12Z` is NOT string order), so times are compared as
// nanoseconds since the epoch.
const RFC3339 = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/

export function toNs(time: string): bigint | null {
  const m = RFC3339.exec(time)
  if (!m) return null
  const sec = Date.parse(`${m[1]}Z`)
  if (Number.isNaN(sec)) return null
  return BigInt(sec / 1000) * 1_000_000_000n + BigInt((m[2] ?? '').padEnd(9, '0'))
}

export function fromNs(ns: bigint): string {
  const sec = ns / 1_000_000_000n
  const frac = String(ns % 1_000_000_000n).padStart(9, '0')
  return `${new Date(Number(sec) * 1000).toISOString().slice(0, 19)}.${frac}Z`
}

/**
 * Page cursor, opaque to the client: the oldest time on the page and how many lines of the pages
 * so far carry exactly that time. The next page asks for `end = time + 1ns` (inclusive of that
 * time) and `offset = count`, so lines sharing the boundary time are neither dropped nor repeated.
 */
export interface PageCursor {
  boundaryNs: bigint
  end: string
  offset: number
}

export function encodeCursor(boundaryNs: bigint, count: number): string {
  return Buffer.from(`${boundaryNs}:${count}`).toString('base64url')
}

export function decodeCursor(token: string): PageCursor | null {
  const m = /^(\d{1,19}):(\d{1,6})$/.exec(Buffer.from(token, 'base64url').toString('utf8'))
  if (!m) return null
  return { boundaryNs: BigInt(m[1]), end: fromNs(BigInt(m[1]) + 1n), offset: Number(m[2]) }
}
