export type Sink = 'file' | 'victorialogs' | 'retention'

const MINUTE_MS = 60_000

const lastReported = new Map<Sink, number>()

/**
 * One JSON line on stderr, at most once per minute per sink. Never through the logger: the logger is
 * what is failing.
 */
export function reportSinkFailure(sink: Sink, err: unknown): void {
  const now = Date.now()
  const last = lastReported.get(sink)
  if (last !== undefined && now - last < MINUTE_MS) return
  lastReported.set(sink, now)
  const e = err instanceof Error ? err : undefined
  process.stderr.write(
    JSON.stringify({
      level: 'error',
      time: new Date(now).toISOString(),
      service: 'example-workbench-backend',
      context: 'LogDestination',
      msg: `log sink ${sink} failed; its lines are dropped (reported at most once a minute)`,
      sink,
      err: e
        ? // fetch reports "fetch failed" and keeps the reason (ECONNREFUSED, ...) in `cause`.
          { type: e.name, message: e.message, cause: causeText(e.cause), stack: e.stack }
        : { type: 'Error', message: String(err) },
    }) + '\n',
  )
}

// `cause` is whatever the thrower attached: printed as `String()` prints it for an Error and a
// primitive, as the default object tag otherwise. A falsy cause stays as it is.
function causeText(cause: unknown): unknown {
  if (!cause) return cause
  if (cause instanceof Error) return cause.toString()
  if (typeof cause === 'string') return cause
  if (typeof cause === 'number' || typeof cause === 'boolean' || typeof cause === 'bigint') {
    return String(cause)
  }
  return Object.prototype.toString.call(cause)
}
