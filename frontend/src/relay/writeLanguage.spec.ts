import { describe, expect, it } from 'vitest'
import { hasChinese, stripChinese } from './writeLanguage'

// Built from code points so this spec stays free of literal Chinese.
const HAN_WORD = String.fromCodePoint(0x767b, 0x5f55)

describe('writeLanguage', () => {
  it('detects Chinese', () => {
    expect(hasChinese(`Login ${HAN_WORD}`)).toBe(true)
    expect(hasChinese('Anmeldung')).toBe(false)
  })

  it('strips Chinese but keeps the line breaks of a multi-line draft', () => {
    expect(stripChinese(`First line ${HAN_WORD} here\n\nSecond ${HAN_WORD} line`)).toBe(
      'First line here\n\nSecond line',
    )
  })

  // Pinned rather than "fixed": the mock is a stand-in, so it does not invent a separator.
  it('joins the Latin words on either side of a removed run without a space', () => {
    expect(stripChinese(`Login${HAN_WORD}works`)).toBe('Loginworks')
  })

  it('can be called repeatedly (no global-regex state leaks between calls)', () => {
    expect(stripChinese(`a ${HAN_WORD} b`)).toBe('a b')
    expect(stripChinese(`a ${HAN_WORD} b`)).toBe('a b')
  })
})
