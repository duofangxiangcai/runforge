import { describe, expect, it } from 'vitest'
import type { ProjectRepositorySetView } from '@/stores/projects'
import {
  groupByNamespace,
  lineDraft,
  lineRefs,
  refRows,
  repoOptions,
  splitRepoPath,
} from './projectSetRows'

function view(): ProjectRepositorySetView {
  const repositories = [
    {
      repo: 'example/Docs',
      role: 'write' as const,
      anchor: true,
      clone: null,
      note: '',
      addedBy: 'a',
      addedAt: '',
    },
    {
      repo: 'example/legacy',
      role: 'read' as const,
      anchor: false,
      clone: null,
      note: '',
      addedBy: 'a',
      addedAt: '',
    },
  ]
  return {
    set: {
      projectId: 4,
      key: 'sampleapp',
      name: 'SampleApp',
      status: 'active',
      settings: { repoCap: 3, intake: false, repoTickets: false },
      repositories,
      lines: [
        { line: 'default', label: 'Default', isDefault: true, refs: { 'example/docs': 'develop' } },
        { line: 'v5', label: '5.0', isDefault: false, refs: { 'example/legacy': 'version/5' } },
      ],
    },
    anchor: 'example/Docs',
    repositories: repositories.map((r) => ({ ...r, bound: r.role === 'write' })),
    anchorFreeze: { held: false, runs: [] },
  }
}

describe('repoOptions', () => {
  it('lists bound repositories first, then lookup hits, each once, members left out', () => {
    const options = repoOptions(
      ['example/api', 'example/docs'],
      [
        { path: 'Example/API', name: 'api' },
        { path: 'example/web', name: 'web' },
      ],
      ['example/Docs'],
      (r) => `${r} (bound)`,
    )
    expect(options).toEqual([
      { label: 'example/api (bound)', value: 'example/api' },
      { label: 'example/web', value: 'example/web' },
    ])
  })
})

describe('refRows', () => {
  it('gives each repository its branch per line, null where the line names none', () => {
    expect(refRows(view())).toEqual([
      {
        repo: 'example/Docs',
        role: 'write',
        anchor: true,
        bound: true,
        refs: { default: 'develop', v5: null },
      },
      {
        repo: 'example/legacy',
        role: 'read',
        anchor: false,
        bound: false,
        refs: { default: null, v5: 'version/5' },
      },
    ])
  })
})

describe('lineDraft and lineRefs', () => {
  it('starts a line form from its refs and sends them trimmed, empty meaning none', () => {
    const v = view()
    expect(lineDraft(v, v.set.lines[0])).toEqual({
      'example/Docs': 'develop',
      'example/legacy': '',
    })
    expect(lineDraft(v, null)).toEqual({ 'example/Docs': '', 'example/legacy': '' })
    expect(lineRefs({ 'example/Docs': ' main ', 'example/legacy': undefined })).toEqual({
      'example/Docs': 'main',
      'example/legacy': '',
    })
  })
})

// Addendum 2026-11-05 "entering many repositories", E5: the page groups the set by namespace.
describe('splitRepoPath', () => {
  it('splits a path into its namespace and its last segment', () => {
    expect(splitRepoPath('bitbucket/PSA/person')).toEqual({
      namespace: 'bitbucket/PSA',
      name: 'person',
    })
    expect(splitRepoPath('example/docs')).toEqual({ namespace: 'example', name: 'docs' })
  })

  it('gives a path without a slash an empty namespace', () => {
    expect(splitRepoPath('standalone')).toEqual({ namespace: '', name: 'standalone' })
  })
})

describe('groupByNamespace', () => {
  const repo = (path: string, anchor = false) => ({ repo: path, anchor })

  it('groups by namespace, groups and repositories sorted by name regardless of case', () => {
    const groups = groupByNamespace([
      repo('example/docs'),
      repo('bitbucket/PSA/subscription-service'),
      repo('bitbucket/PSA/person'),
      repo('bitbucket/PSA/Article'),
      repo('Alpha/api'),
    ])
    expect(groups.map((g) => [g.namespace, g.repositories.map((r) => r.repo)])).toEqual([
      ['Alpha', ['Alpha/api']],
      [
        'bitbucket/PSA',
        ['bitbucket/PSA/Article', 'bitbucket/PSA/person', 'bitbucket/PSA/subscription-service'],
      ],
      ['example', ['example/docs']],
    ])
  })

  it('keeps a nested namespace apart from its parent', () => {
    const groups = groupByNamespace([repo('bitbucket/PSA/person'), repo('bitbucket/tools')])
    expect(groups.map((g) => g.namespace)).toEqual(['bitbucket', 'bitbucket/PSA'])
  })

  it('treats namespaces that differ only in case as one group', () => {
    const groups = groupByNamespace([repo('example/docs'), repo('Example/api')])
    expect(groups).toHaveLength(1)
    expect(groups[0].repositories.map((r) => r.repo)).toEqual(['Example/api', 'example/docs'])
  })

  it('puts paths without a slash into one group with an empty namespace, first', () => {
    const groups = groupByNamespace([repo('example/docs'), repo('zeta'), repo('Beta')])
    expect(groups.map((g) => [g.namespace, g.repositories.map((r) => r.repo)])).toEqual([
      ['', ['Beta', 'zeta']],
      ['example', ['example/docs']],
    ])
  })

  it('keeps each row as it is, so the anchor stays marked', () => {
    const anchor = repo('example/docs', true)
    const groups = groupByNamespace([repo('example/api'), anchor])
    expect(groups[0].repositories).toEqual([repo('example/api'), anchor])
    expect(groups[0].repositories[1]).toBe(anchor)
  })

  it('gives no group for an empty set', () => {
    expect(groupByNamespace([])).toEqual([])
  })
})
