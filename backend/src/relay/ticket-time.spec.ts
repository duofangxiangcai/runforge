import { readErpnextTimeZone, wallClockToUtcIso } from './ticket-time'

describe('wallClockToUtcIso', () => {
  it('reads a Europe/Berlin winter time as UTC+1', () => {
    expect(wallClockToUtcIso('2026-01-15 10:00:00', 'Europe/Berlin')).toBe(
      '2026-01-15T09:00:00.000Z',
    )
  })

  it('reads a Europe/Berlin summer time as UTC+2', () => {
    expect(wallClockToUtcIso('2026-07-15 10:00:00', 'Europe/Berlin')).toBe(
      '2026-07-15T08:00:00.000Z',
    )
  })

  it('uses the offset in force right after each DST switch', () => {
    expect(wallClockToUtcIso('2026-03-29 03:30:00', 'Europe/Berlin')).toBe(
      '2026-03-29T01:30:00.000Z',
    )
    expect(wallClockToUtcIso('2026-10-25 03:30:00', 'Europe/Berlin')).toBe(
      '2026-10-25T02:30:00.000Z',
    )
  })

  // Times a single offset lookup gets wrong: the lookup at the naive instant lands on the other
  // side of the switch, so only re-checking the offset at the corrected instant is right.
  it('re-checks the offset at the corrected instant on both switch days', () => {
    expect(wallClockToUtcIso('2026-03-29 01:30:00', 'Europe/Berlin')).toBe(
      '2026-03-29T00:30:00.000Z',
    )
    expect(wallClockToUtcIso('2026-10-25 01:59:59', 'Europe/Berlin')).toBe(
      '2026-10-24T23:59:59.000Z',
    )
  })

  it('keeps fractional seconds, cut to milliseconds', () => {
    expect(wallClockToUtcIso('2026-10-21 08:41:11.792345', 'Europe/Berlin')).toBe(
      '2026-10-21T06:41:11.792Z',
    )
    expect(wallClockToUtcIso('2026-10-21 08:41:11.7', 'Europe/Berlin')).toBe(
      '2026-10-21T06:41:11.700Z',
    )
  })

  it('crosses the day boundary when the offset does', () => {
    expect(wallClockToUtcIso('2026-07-15 01:30:00', 'Europe/Berlin')).toBe(
      '2026-07-14T23:30:00.000Z',
    )
  })

  it('reads a naive UTC time unchanged', () => {
    expect(wallClockToUtcIso('2026-10-21 06:41:11.792', 'UTC')).toBe('2026-10-21T06:41:11.792Z')
  })

  it('answers empty for empty, malformed or impossible input instead of throwing', () => {
    expect(wallClockToUtcIso('', 'Europe/Berlin')).toBe('')
    expect(wallClockToUtcIso('yesterday', 'Europe/Berlin')).toBe('')
    expect(wallClockToUtcIso('2026-02-30 10:00:00', 'Europe/Berlin')).toBe('')
    expect(wallClockToUtcIso('2026-01-15 10:00:00', 'Not/AZone')).toBe('')
  })
})

describe('readErpnextTimeZone', () => {
  it('defaults to Europe/Berlin', () => {
    expect(readErpnextTimeZone({})).toBe('Europe/Berlin')
    expect(readErpnextTimeZone({ ERPNEXT_TIME_ZONE: '  ' })).toBe('Europe/Berlin')
  })

  it('takes a valid IANA name', () => {
    expect(readErpnextTimeZone({ ERPNEXT_TIME_ZONE: 'Asia/Shanghai' })).toBe('Asia/Shanghai')
  })

  it('fails naming an invalid zone', () => {
    expect(() => readErpnextTimeZone({ ERPNEXT_TIME_ZONE: 'Mars/Olympus' })).toThrow(
      /ERPNEXT_TIME_ZONE "Mars\/Olympus"/,
    )
  })
})
