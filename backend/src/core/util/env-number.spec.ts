import { parseEnvNumber, parsePositiveEnv, parseWholeNonNegativeEnv } from './env-number'

describe('parseEnvNumber', () => {
  it('falls back for unset, blank and whitespace-only text', () => {
    expect(parseEnvNumber(undefined, 7)).toBe(7)
    expect(parseEnvNumber('', 7)).toBe(7)
    expect(parseEnvNumber('   ', 7)).toBe(7)
  })

  it('falls back for non-numeric text and never reads a prefix', () => {
    expect(parseEnvNumber('abc', 7)).toBe(7)
    expect(parseEnvNumber('12abc', 7)).toBe(7)
    expect(parseEnvNumber('NaN', 7)).toBe(7)
    expect(parseEnvNumber('Infinity', 7)).toBe(7)
  })

  // Number() reads '0x10' as 16, '0b101' as 5 and '0o17' as 15. Nobody writes a minute count or a
  // byte budget in hex on purpose, so a radix prefix is a typo and falls back like any other.
  it('falls back for hex, binary and octal text that Number() would read', () => {
    expect(parseEnvNumber('0x10', 7)).toBe(7)
    expect(parseEnvNumber(' 0X10', 7)).toBe(7)
    expect(parseEnvNumber('0b101', 7)).toBe(7)
    expect(parseEnvNumber('0o17', 7)).toBe(7)
  })

  it('accepts whatever Number() accepts in full, fractions and negatives included by default', () => {
    expect(parseEnvNumber('30', 7)).toBe(30)
    expect(parseEnvNumber(' 30 ', 7)).toBe(30)
    expect(parseEnvNumber('0.5', 7)).toBe(0.5)
    expect(parseEnvNumber('-3', 7)).toBe(-3)
    expect(parseEnvNumber('1e3', 7)).toBe(1000)
    expect(parseEnvNumber('0', 7)).toBe(0)
  })

  it('rejects fractions only when asked to', () => {
    expect(parseEnvNumber('1.5', 7, { integer: true })).toBe(7)
    expect(parseEnvNumber('2', 7, { integer: true })).toBe(2)
  })

  it('applies an inclusive minimum, an exclusive minimum and a maximum', () => {
    expect(parseEnvNumber('1', 7, { min: 1 })).toBe(1)
    expect(parseEnvNumber('0', 7, { min: 1 })).toBe(7)
    expect(parseEnvNumber('1', 7, { min: 1, exclusive: true })).toBe(7)
    expect(parseEnvNumber('1.1', 7, { min: 1, exclusive: true })).toBe(1.1)
    expect(parseEnvNumber('168', 7, { max: 168 })).toBe(168)
    expect(parseEnvNumber('169', 7, { max: 168 })).toBe(7)
  })

  it('returns the fallback as given, undefined included', () => {
    expect(parseEnvNumber('nope', undefined)).toBeUndefined()
  })
})

describe('parsePositiveEnv', () => {
  it('keeps positive numbers, fractions included, and rejects zero and negatives', () => {
    expect(parsePositiveEnv('0.5', 9)).toBe(0.5)
    expect(parsePositiveEnv('0', 9)).toBe(9)
    expect(parsePositiveEnv('-1', 9)).toBe(9)
    expect(parsePositiveEnv('', 9)).toBe(9)
  })
})

describe('parseWholeNonNegativeEnv', () => {
  it('keeps an explicit zero and rejects fractions, negatives and junk', () => {
    expect(parseWholeNonNegativeEnv('0', 9)).toBe(0)
    expect(parseWholeNonNegativeEnv('15', 9)).toBe(15)
    expect(parseWholeNonNegativeEnv('1.5', 9)).toBe(9)
    expect(parseWholeNonNegativeEnv('-1', 9)).toBe(9)
    expect(parseWholeNonNegativeEnv('x', 9)).toBe(9)
    expect(parseWholeNonNegativeEnv(undefined, 9)).toBe(9)
  })
})
