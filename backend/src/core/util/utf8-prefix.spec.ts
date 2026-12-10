import { utf8Prefix } from './utf8-prefix'

const bytes = (text: string): number => Buffer.byteLength(text, 'utf8')

describe('utf8Prefix', () => {
  it('answers the text itself when it fits', () => {
    expect(utf8Prefix('hello', 5)).toBe('hello')
    expect(utf8Prefix('über', 5)).toBe('über')
  })

  it('answers nothing for a limit of zero or less', () => {
    expect(utf8Prefix('hello', 0)).toBe('')
    expect(utf8Prefix('hello', -3)).toBe('')
  })

  it('keeps the longest prefix that fits, in bytes rather than characters', () => {
    expect(utf8Prefix('abcdef', 4)).toBe('abcd')
    // Each 'ü' is two bytes: five bytes hold two of them, never two and a half.
    expect(utf8Prefix('üüü', 5)).toBe('üü')
    const long = 'ü'.repeat(10_000)
    const cut = utf8Prefix(long, 16_383)
    expect(bytes(cut)).toBeLessThanOrEqual(16_383)
    expect(cut).toBe('ü'.repeat(8_191))
  })

  it('never ends inside a surrogate pair', () => {
    // '😀' is one pair, four bytes.
    expect(utf8Prefix('a😀b', 4)).toBe('a')
    expect(utf8Prefix('a😀b', 5)).toBe('a😀')
    const cut = utf8Prefix('😀'.repeat(1_000), 4_002)
    expect(cut).toBe('😀'.repeat(1_000).slice(0, 2_000))
  })
})
