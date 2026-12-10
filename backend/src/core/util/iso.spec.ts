import { isoFromDb, isoOrNull } from './iso'

describe('isoFromDb', () => {
  const iso = '2026-01-02T03:04:05.000Z'

  it('formats a Date', () => {
    expect(isoFromDb(new Date('2026-01-02T03:04:05Z'))).toBe(iso)
  })

  it('parses a string', () => {
    expect(isoFromDb('2026-01-02T03:04:05Z')).toBe(iso)
  })

  it("parses pg's text form of a timestamptz into the same instant as its Date", () => {
    expect(isoFromDb('2026-10-16 23:19:25.482+00')).toBe('2026-10-16T23:19:25.482Z')
    expect(isoFromDb(new Date('2026-10-16T23:19:25.482Z'))).toBe('2026-10-16T23:19:25.482Z')
  })

  it('throws RangeError on an unparseable value', () => {
    expect(() => isoFromDb('garbage')).toThrow(RangeError)
  })

  // Named: a value that is no instant must not become a silently wrong one, and the log says which.
  it('names the value it cannot read, an absent one included', () => {
    expect(() => isoFromDb('yesterday-ish')).toThrow('not a timestamp: "yesterday-ish"')
    expect(() => isoFromDb(null)).toThrow('not a timestamp: null')
    expect(() => isoFromDb(undefined)).toThrow('not a timestamp: undefined')
  })
})

describe('isoOrNull', () => {
  it('maps null and undefined to null', () => {
    expect(isoOrNull(null)).toBeNull()
    expect(isoOrNull(undefined)).toBeNull()
  })

  it('passes a non-Date through as a string', () => {
    expect(isoOrNull('x')).toBe('x')
  })

  it('formats a Date', () => {
    expect(isoOrNull(new Date(0))).toBe('1970-01-01T00:00:00.000Z')
  })
})
