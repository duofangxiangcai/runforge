import { isRecord } from './is-record'

describe('isRecord', () => {
  it('accepts a plain object', () => {
    expect(isRecord({})).toBe(true)
  })

  it('rejects an array and null', () => {
    expect(isRecord([])).toBe(false)
    expect(isRecord(null)).toBe(false)
  })

  it('rejects primitives', () => {
    expect(isRecord('s')).toBe(false)
    expect(isRecord(0)).toBe(false)
    expect(isRecord(undefined)).toBe(false)
  })
})
