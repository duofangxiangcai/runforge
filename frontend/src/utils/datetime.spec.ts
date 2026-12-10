import { describe, it, expect } from 'vitest'
import { defaultZoneForLocale, formatDateTime, formatTime, formatDate } from './datetime'

describe('datetime utils', () => {
  const iso = '2026-06-22T09:00:00Z' // 17:00 in Shanghai, 11:00 in Berlin (CEST)

  it('defaultZoneForLocale: zh → Shanghai, else Berlin', () => {
    expect(defaultZoneForLocale('zh')).toBe('Asia/Shanghai')
    expect(defaultZoneForLocale('en')).toBe('Europe/Berlin')
    expect(defaultZoneForLocale('de')).toBe('Europe/Berlin')
  })

  it('formatTime renders the wall-clock of the target zone', () => {
    expect(formatTime(iso, 'Asia/Shanghai', 'en')).toContain('17')
    expect(formatTime(iso, 'Europe/Berlin', 'en')).toContain('11')
  })

  it('formatDateTime includes the zone-adjusted time', () => {
    expect(formatDateTime(iso, 'Asia/Shanghai', 'en')).toContain('17')
  })

  it('formatDate renders a date (no crash)', () => {
    expect(formatDate(iso, 'Europe/Berlin', 'en')).not.toBe('—')
  })

  it('invalid/empty input → em dash', () => {
    expect(formatTime('', 'Europe/Berlin', 'en')).toBe('—')
    expect(formatDateTime('not-a-date', 'Asia/Shanghai', 'en')).toBe('—')
  })
})
