import type { LogLevel } from '../core/logging/logging.config'

// LogsQL reference: https://docs.victoriametrics.com/victorialogs/logsql/
//  - a phrase is a double-quoted string with Go-style escapes (`\"`, `\\`, `\n`, `\xNN`),
//  - `_time:[from, to)` is a half-open range, `field:"phrase"` filters one field,
//    `field:="v"` is an exact match, `field:in("a", "b")` matches any exact value, a bare phrase filters `_msg`,
//  - `(a OR b)` groups a logical filter; space between filters is AND.
// Nested JSON is flattened with `.`: https://docs.victoriametrics.com/victorialogs/keyconcepts/
// Query endpoints: https://docs.victoriametrics.com/victorialogs/querying/

export interface LogFilters {
  from: string
  to: string
  levels?: LogLevel[]
  context?: string
  reqId?: string
  runId?: string
  username?: string
  text?: string
}

/**
 * C0 controls and DEL. Built from char codes: `no-control-regex` rejects them in a literal pattern,
 * and a disable directive drifts off its line when the call is reformatted.
 */
const char = (code: number) => String.fromCodePoint(code)
const CONTROL = new RegExp(`[${char(0x00)}-${char(0x1f)}${char(0x7f)}]`, 'g')

/** Go string-literal escapes, which LogsQL strings follow: control characters stay literal. */
function escape(value: string): string {
  return value
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r')
    .replaceAll('\t', '\\t')
    .replace(CONTROL, (c) => `\\x${c.codePointAt(0)!.toString(16).padStart(2, '0')}`)
}

/** One user-supplied value as one LogsQL phrase: nothing in it can end the string or add a filter. */
export function phrase(value: string): string {
  return `"${escape(value)}"`
}

/** Exact whole-value match (`field:="value"`), for ids. */
export function exact(value: string): string {
  return `="${escape(value)}"`
}

/** `userRef` is the pseudonym already derived from `username` by the caller. */
export function buildLogsQuery(filters: LogFilters & { userRef?: string }): string {
  const parts = [`_time:[${filters.from}, ${filters.to})`]
  if (filters.levels?.length) parts.push(`level:in(${filters.levels.map(phrase).join(',')})`)
  if (filters.context) parts.push(`context:${phrase(filters.context)}`)
  // A browser report (source=client) carries the id of the failed request it reports as
  // `client.requestId` (nested JSON is flattened with `.`, see the key-concepts docs).
  if (filters.reqId)
    parts.push(`(reqId:${exact(filters.reqId)} OR client.requestId:${exact(filters.reqId)})`)
  if (filters.runId) parts.push(`runId:${exact(filters.runId)}`)
  if (filters.userRef) parts.push(`userRef:${exact(filters.userRef)}`)
  if (filters.text) parts.push(phrase(filters.text))
  return parts.join(' ')
}
