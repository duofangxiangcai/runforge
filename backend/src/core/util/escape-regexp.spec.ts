import { escapeRegExp } from './escape-regexp'

describe('escapeRegExp', () => {
  it('builds a regex that matches exactly the literal', () => {
    const literal = 'a.b*c(d)[e]\\'
    const re = new RegExp(`^${escapeRegExp(literal)}$`)
    expect(re.test(literal)).toBe(true)
    expect(re.test('aXb*c(d)[e]\\')).toBe(false)
  })

  it('leaves a slash alone', () => {
    expect(escapeRegExp('a/b')).toBe('a/b')
  })
})
