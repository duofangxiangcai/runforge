import type { CodePath } from '../../kb/front-matter'
import { globsFor, repositoriesOf, repositoryNameOf } from './repositories'

const CORE = '/srv/repos/sampleapp-core'
const PPA = '/srv/repos/sampleapp-ppa'
const path = (repo: string, glob: string): CodePath => ({ repo, glob })

describe('repositoryNameOf', () => {
  it('takes the last segment, whatever the separator, and ignores a trailing one', () => {
    expect(repositoryNameOf(CORE)).toBe('sampleapp-core')
    expect(repositoryNameOf('/srv/repos/sampleapp-core/')).toBe('sampleapp-core')
    expect(repositoryNameOf('C:\\Projects\\sampleapp\\SampleApp-Core')).toBe('SampleApp-Core')
  })
})

describe('repositoriesOf', () => {
  it('resolves a repository name to the root whose directory carries that name', () => {
    const scope = repositoriesOf([path('sampleapp-core', 'src/**')], [CORE, PPA])
    expect(scope).toEqual({ roots: [CORE], unresolved: [], fellBack: false })
  })

  it('folds case, because one side is a path on disk and the other is prose in a page', () => {
    const roots = ['C:\\Projects\\sampleapp\\SampleApp-Core']
    const scope = repositoriesOf([path('sampleapp-core', 'src/**')], roots)
    expect(scope.roots).toEqual(roots)
    expect(scope.fellBack).toBe(false)
  })

  it('keeps the order the page names its repositories in, and never repeats a root', () => {
    const paths = [
      path('sampleapp-ppa', 'src/**'),
      path('sampleapp-core', 'a/**'),
      path('sampleapp-core', 'b/**'),
    ]
    expect(repositoriesOf(paths, [CORE, PPA]).roots).toEqual([PPA, CORE])
  })

  it('reports a name no root answers to, and still resolves the others', () => {
    const paths = [path('sampleapp-core', 'src/**'), path('paradise-knowledge', 'docs/**')]
    expect(repositoriesOf(paths, [CORE, PPA])).toEqual({
      roots: [CORE],
      unresolved: ['paradise-knowledge'],
      fellBack: false,
    })
  })

  it('takes every configured root when the page names no repository at all', () => {
    expect(repositoriesOf([], [CORE, PPA])).toEqual({
      roots: [CORE, PPA],
      unresolved: [],
      fellBack: true,
    })
  })

  it('takes every configured root when no name resolves, and says that it fell back', () => {
    const scope = repositoriesOf([path('paradise-knowledge', 'docs/**')], [CORE, PPA])
    expect(scope).toEqual({
      roots: [CORE, PPA],
      unresolved: ['paradise-knowledge'],
      fellBack: true,
    })
  })

  it('answers with no root when none is configured, rather than pretending to search', () => {
    expect(repositoriesOf([path('sampleapp-core', 'src/**')], [])).toEqual({
      roots: [],
      unresolved: ['sampleapp-core'],
      fellBack: true,
    })
  })
})

describe('globsFor', () => {
  it('answers the globs the page records for that root, in the order the page writes them', () => {
    const paths = [
      path('sampleapp-core', 'a/**'),
      path('sampleapp-ppa', 'z/**'),
      path('sampleapp-core', 'b/**'),
    ]
    expect(globsFor(paths, CORE)).toEqual(['a/**', 'b/**'])
  })

  it('answers nothing for a root the page never named, which is the fallback case', () => {
    expect(globsFor([path('sampleapp-core', 'a/**')], PPA)).toEqual([])
  })
})
