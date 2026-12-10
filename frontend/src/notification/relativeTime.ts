// A small locale-aware "relative time" helper. `useTimeFormat.ts` only formats absolute date/time
// (`dateTime` / `time` / `date`) — it has no relative form, so this fills that gap rather than
// re-implementing the absolute half. Built on `Intl.RelativeTimeFormat` (locale-aware out of the
// box) instead of a hand-rolled "5m ago" string, so it reads correctly in every locale this app
// ships (en/de/zh) with no translation key per unit.

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 60 * 60 * 24 * 365],
  ['month', 60 * 60 * 24 * 30],
  ['week', 60 * 60 * 24 * 7],
  ['day', 60 * 60 * 24],
  ['hour', 60 * 60],
  ['minute', 60],
]

export function relativeTime(iso: string, locale: string, now: number = Date.now()): string {
  const then = new Date(iso).getTime()
  if (Number.isNaN(then)) return ''
  const diffSeconds = Math.round((then - now) / 1000)
  const magnitude = Math.abs(diffSeconds)
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' })
  if (magnitude < 60) return rtf.format(0, 'second')
  for (const [unit, secondsInUnit] of UNITS) {
    if (magnitude >= secondsInUnit) {
      return rtf.format(Math.round(diffSeconds / secondsInUnit), unit)
    }
  }
  return rtf.format(0, 'second')
}
