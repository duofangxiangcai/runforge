import { errorMessage } from './error-message'

describe('errorMessage', () => {
  it('returns the message of an Error and of its subclasses', () => {
    expect(errorMessage(new Error('boom'))).toBe('boom')
    expect(errorMessage(new TypeError('bad type'))).toBe('bad type')
  })

  it('stringifies non-Error values', () => {
    expect(errorMessage('plain')).toBe('plain')
    expect(errorMessage(42)).toBe('42')
    expect(errorMessage(null)).toBe('null')
    expect(errorMessage(undefined)).toBe('undefined')
  })

  it('does not throw when stringifying throws', () => {
    const hostile = {
      toString(): string {
        throw new Error('no')
      },
    }
    expect(errorMessage(hostile)).toBe('unstringifiable error')
    expect(errorMessage(Object.create(null))).toBe('unstringifiable error')
  })
})
