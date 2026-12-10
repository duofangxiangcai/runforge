import { parseCodeSearchRoots } from './code-search-config'

// Treat everything as existing, unless a single test case narrows it down itself.
const ALL = () => true

describe('parseCodeSearchRoots', () => {
  it('not configured / empty / all whitespace → empty list (the whole feature is off)', () => {
    expect(parseCodeSearchRoots(undefined, ALL)).toEqual([])
    expect(parseCodeSearchRoots('', ALL)).toEqual([])
    expect(parseCodeSearchRoots('   ', ALL)).toEqual([])
  })

  it('comma-separated, trimmed entry by entry, empty entries dropped', () => {
    expect(parseCodeSearchRoots(' /srv/a , /srv/b ,, ', ALL)).toEqual(['/srv/a', '/srv/b'])
  })

  it('a relative path is a configuration error, it throws and names that entry', () => {
    expect(() => parseCodeSearchRoots('/srv/a,relative/dir', ALL)).toThrow(/relative\/dir/)
  })

  // The asserted pattern is the **word characteristic of the branch**, not `/\.\./`: the latter is
  // satisfied by the path echoed in the error message, so an error thrown from the absolute branch
  // would go green just as well — the messages of both branches carry that original path containing
  // `..`. "must not contain" only appears in this one branch.
  it('a path containing a .. segment throws — after normalization it can escape the registered scope', () => {
    expect(() => parseCodeSearchRoots('/srv/a/../..', ALL)).toThrow(/must not contain/)
  })

  it('a directory that does not exist is dropped silently, so the whole backend still comes up', () => {
    expect(parseCodeSearchRoots('/srv/a,/srv/gone', (p) => p === '/srv/a')).toEqual(['/srv/a'])
  })

  it('none of them exist → empty list, instead of throwing', () => {
    expect(parseCodeSearchRoots('/srv/gone', () => false)).toEqual([])
  })

  it('deduplicates while preserving the order', () => {
    expect(parseCodeSearchRoots('/srv/a,/srv/b,/srv/a', ALL)).toEqual(['/srv/a', '/srv/b'])
  })
})
