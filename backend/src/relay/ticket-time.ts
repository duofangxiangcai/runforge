// One comparable time across the ticket sources (L-0208). ERPNext stores naive site-local
// 'YYYY-MM-DD HH:MM:SS[.ffffff]' strings, Jira and the internal source naive UTC ones, so comparing
// `modified` as text across sources sorts ERPNext rows hours off. Each mapper therefore also fills an
// ISO 8601 UTC time (`modifiedUtc`, `atUtc`), and every cross-source sort uses that instead.

// Injection token for the ERPNext site's IANA time zone (bound in RelayModule from ERPNEXT_TIME_ZONE).
export const ERPNEXT_TIME_ZONE = Symbol('ERPNEXT_TIME_ZONE')

export const DEFAULT_ERPNEXT_TIME_ZONE = 'Europe/Berlin'

const NAIVE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?$/

const formatters = new Map<string, Intl.DateTimeFormat>()

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    })
    formatters.set(timeZone, f)
  }
  return f
}

// How far `timeZone`'s wall clock is ahead of UTC at `instant` (ms since the epoch).
function offsetAt(instant: number, timeZone: string): number {
  const parts = formatterFor(timeZone).formatToParts(new Date(instant))
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((p) => p.type === type)?.value)
  const wall = Date.UTC(
    part('year'),
    part('month') - 1,
    part('day'),
    part('hour'),
    part('minute'),
    part('second'),
  )
  return wall - Math.floor(instant / 1000) * 1000
}

// A naive wall-clock time in `timeZone` -> ISO 8601 UTC ('2026-10-21T06:41:11.792Z'), DST-correct.
// '' for anything unreadable (empty, malformed, an impossible date, an unknown zone), never a throw:
// a list read must not fail over one odd timestamp. The offset is looked up twice so a time just
// past a DST switch uses the offset in force at that time, not the one an hour earlier; a wall-clock
// time inside the spring-forward gap or the autumn overlap resolves to one of its neighbours.
export function wallClockToUtcIso(naive: string, timeZone: string): string {
  const m = NAIVE.exec(naive.trim())
  if (!m) return ''
  const [, y, mo, d, h, mi, s, frac = ''] = m
  const asUtc = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s, Number(frac.padEnd(3, '0').slice(0, 3)))
  if (new Date(asUtc).toISOString().slice(0, 19) !== `${y}-${mo}-${d}T${h}:${mi}:${s}`) return ''
  try {
    const first = asUtc - offsetAt(asUtc, timeZone)
    return new Date(asUtc - offsetAt(first, timeZone)).toISOString()
  } catch {
    return ''
  }
}

// ERPNEXT_TIME_ZONE, the IANA zone ERPNext's naive timestamps are in. An unknown name fails startup
// naming it, rather than every ERPNext row sorting with an empty time.
export function readErpnextTimeZone(env: NodeJS.ProcessEnv): string {
  const zone = (env.ERPNEXT_TIME_ZONE ?? '').trim() || DEFAULT_ERPNEXT_TIME_ZONE
  try {
    formatterFor(zone)
  } catch {
    throw new Error(`ERPNEXT_TIME_ZONE "${zone}" is not an IANA time zone name`)
  }
  return zone
}
