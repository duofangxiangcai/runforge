import { globMatch, globToRegExp } from './glob'

describe('globMatch', () => {
  it('`*` and `?` stay within one segment', () => {
    expect(globMatch('src/*.ts', 'src/a.ts')).toBe(true)
    expect(globMatch('src/*.ts', 'src/x/a.ts')).toBe(false)
    expect(globMatch('a?c', 'abc')).toBe(true)
    expect(globMatch('a?c', 'a/c')).toBe(false)
  })
  it('`**/` is zero or more whole directories, never part of a name', () => {
    expect(globMatch('src/**/x.ts', 'src/x.ts')).toBe(true)
    expect(globMatch('src/**/x.ts', 'src/a/b/x.ts')).toBe(true)
    expect(globMatch('src/**/x.ts', 'src/ax.ts')).toBe(false)
    expect(globMatch('agent/**', 'agent/u1/x')).toBe(true)
    expect(globMatch('agent/**', 'main')).toBe(false)
  })
  it('regex metacharacters are literal; flags pass through', () => {
    expect(globMatch('a.b', 'axb')).toBe(false)
    expect(globToRegExp('*.PEM', 'i').test('key.pem')).toBe(true)
  })
})
