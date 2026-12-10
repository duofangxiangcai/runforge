export type TimeZone = 'Asia/Shanghai' | 'Europe/Berlin'

// Default zone when the user hasn't picked one: Chinese UI → China time, otherwise Germany time.
export function defaultZoneForLocale(locale: string): TimeZone {
  return locale === 'zh' ? 'Asia/Shanghai' : 'Europe/Berlin'
}

function fmt(iso: string, tz: TimeZone, locale: string, opts: Intl.DateTimeFormatOptions): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  return new Intl.DateTimeFormat(locale, { timeZone: tz, ...opts }).format(d)
}

// Date + time (the default for most timestamps). No year, on purpose: these are recent events in
// lists and feeds, where the year is noise; `formatDate` carries it where a date stands alone.
export function formatDateTime(iso: string, tz: TimeZone, locale: string): string {
  return fmt(iso, tz, locale, {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

// Time only (HH:mm).
export function formatTime(iso: string, tz: TimeZone, locale: string): string {
  return fmt(iso, tz, locale, { hour: '2-digit', minute: '2-digit', hour12: false })
}

// Date only.
export function formatDate(iso: string, tz: TimeZone, locale: string): string {
  return fmt(iso, tz, locale, { day: '2-digit', month: 'short', year: 'numeric' })
}
