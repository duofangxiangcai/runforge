import { isUuid } from './uuid'

describe('isUuid', () => {
  it('accepts the canonical form in either case', () => {
    expect(isUuid('0b9f6c1e-3a2d-4c5b-9e8f-1a2b3c4d5e6f')).toBe(true)
    expect(isUuid('0B9F6C1E-3A2D-4C5B-9E8F-1A2B3C4D5E6F')).toBe(true)
  })
  it('refuses 36 hex-or-dash characters that are not 8-4-4-4-12, and non-strings', () => {
    expect(isUuid('------------------------------------')).toBe(false)
    expect(isUuid('0b9f6c1e3a2d-4c5b-9e8f-1a2b3c4d5e6f-')).toBe(false)
    expect(isUuid('0b9f6c1e-3a2d-4c5b-9e8f-1a2b3c4d5e6g')).toBe(false)
    expect(isUuid(null)).toBe(false)
  })
})
