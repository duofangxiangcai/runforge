import { scanWiki } from './freshness-scan'
import type { GitProbe } from './git-probe'
import type { CorpusPage } from '../write/write-shapes'

const ROOT = '/srv/code/sampleapp-core'

const page = (path: string, codePaths: string, layer: CorpusPage['layer'] = 'L5'): CorpusPage => ({
  wiki: 'general-wiki',
  path,
  layer,
  content: `---\ncode-paths: ${codePaths}\n---\n# ${path}\n`,
})

function probe(overrides: Partial<GitProbe> = {}): GitProbe {
  return {
    filesMatching: async () => ['src/a.ts'],
    commitsSince: async () => 0,
    ...overrides,
  }
}

function scan(pages: CorpusPage[], p: GitProbe, lastEdited = '2026-02-01T00:00:00Z') {
  return scanWiki({
    wiki: 'general-wiki',
    pages,
    lastEdited: async () => lastEdited,
    roots: [ROOT],
    probe: p,
    now: () => new Date('2026-10-12T00:00:00Z'),
  })
}

describe('scanWiki', () => {
  it('reports a page whose recorded code moved after the page was last edited', async () => {
    const report = await scan(
      [page('a.md', "['sampleapp-core:src/**']")],
      probe({ commitsSince: async () => 3 }),
    )

    expect(report.drift).toEqual([
      { page: 'general-wiki/a.md', repo: 'sampleapp-core', glob: 'src/**', commits: 3 },
    ])
    expect(report.dangling).toEqual([])
    expect(report.pagesExamined).toBe(1)
  })

  it('reports a reference whose files are gone as dangling, and does not also call it drift', async () => {
    const report = await scan(
      [page('a.md', "['sampleapp-core:src/gone.ts']")],
      probe({ filesMatching: async () => [], commitsSince: async () => 5 }),
    )

    expect(report.dangling).toEqual([
      { page: 'general-wiki/a.md', repo: 'sampleapp-core', glob: 'src/gone.ts' },
    ])
    expect(report.drift).toEqual([])
  })

  it('reports nothing for a page whose code did not move', async () => {
    const report = await scan([page('a.md', "['sampleapp-core:src/**']")], probe())

    expect(report).toMatchObject({ drift: [], dangling: [], unresolved: [], pagesExamined: 1 })
  })

  it('asks for commits after the page was last edited', async () => {
    const seen: string[] = []
    await scan(
      [page('a.md', "['sampleapp-core:src/**']")],
      probe({
        commitsSince: async (_root, _glob, since) => {
          seen.push(since)
          return 0
        },
      }),
      '2026-02-01T00:00:00Z',
    )

    expect(seen).toEqual(['2026-02-01T00:00:00Z'])
  })

  // The 2026-09-17 ruling: an unresolvable repository name is often the truthful one. And
  // `repositoriesOf` answers EVERY configured root when nothing resolved, which would make this scan
  // read the wrong checkout and report a clean result.
  it('reports a repository this deployment has no checkout of as unresolved', async () => {
    const calls: string[] = []
    const report = await scan(
      [page('a.md', "['other-repo:src/**']")],
      probe({
        filesMatching: async (root) => {
          calls.push(root)
          return []
        },
      }),
    )

    expect(report.unresolved).toEqual([
      {
        page: 'general-wiki/a.md',
        repo: 'other-repo',
        glob: 'src/**',
        reason: 'no checkout of this repository is configured',
      },
    ])
    expect(report.dangling).toEqual([])
    expect(calls).toEqual([]) // the fallback root was never read
  })

  it('refuses an unsafe glob before git is asked', async () => {
    let asked = 0
    const report = await scan(
      [page('a.md', "['sampleapp-core:../etc/**']")],
      probe({
        filesMatching: async () => {
          asked += 1
          return []
        },
      }),
    )

    expect(asked).toBe(0)
    expect(report.unresolved[0]).toMatchObject({
      glob: '../etc/**',
      reason: 'not a repository-relative glob',
    })
  })

  it('does not let one failing reference stop the rest of the page', async () => {
    const report = await scan(
      [page('a.md', "['sampleapp-core:bad/**', 'sampleapp-core:src/**']")],
      probe({
        filesMatching: async (_root, glob) => {
          if (glob === 'bad/**') throw new Error('git blew up')
          return ['src/a.ts']
        },
        commitsSince: async () => 2,
      }),
    )

    expect(report.unresolved).toEqual([
      expect.objectContaining({ glob: 'bad/**', reason: 'git failed: git blew up' }),
    ])
    expect(report.drift).toHaveLength(1)
  })

  it('judges a page with no known last edit for dangling references but not for drift', async () => {
    const report = await scanWiki({
      wiki: 'general-wiki',
      pages: [page('a.md', "['sampleapp-core:src/**']")],
      lastEdited: async () => undefined,
      roots: [ROOT],
      probe: probe({ commitsSince: async () => 9 }),
    })

    expect(report.drift).toEqual([])
    expect(report.unresolved).toEqual([
      expect.objectContaining({
        reason: 'the page has no known last edit, so drift cannot be judged',
      }),
    ])
  })

  it('keeps scanning when the store cannot say when a page was edited', async () => {
    const report = await scanWiki({
      wiki: 'general-wiki',
      pages: [
        page('a.md', "['sampleapp-core:src/**']"),
        page('b.md', "['sampleapp-core:gone/**']"),
      ],
      lastEdited: async () => {
        throw new Error('store down')
      },
      roots: [ROOT],
      probe: probe({
        filesMatching: async (_root, glob) => (glob === 'gone/**' ? [] : ['src/a.ts']),
        commitsSince: async () => 9,
      }),
    })

    expect(report.drift).toEqual([])
    expect(report.dangling).toEqual([expect.objectContaining({ page: 'general-wiki/b.md' })])
    expect(report.unresolved).toEqual([
      expect.objectContaining({
        page: 'general-wiki/a.md',
        reason: 'last edit unknown: store down',
      }),
    ])
  })

  it('counts a page that owes a record and has none, and skips the pages that owe none', async () => {
    const owesNone: CorpusPage[] = [
      page('glossary.md', 'none'),
      {
        wiki: 'general-wiki',
        path: 'mirror.md',
        layer: 'L5',
        content: "---\ncopy-state: mirrored\ncode-paths: ['sampleapp-core:src/**']\n---\nx\n",
      },
      page('memory.md', "['sampleapp-core:src/**']", 'L1'),
    ]
    const bare: CorpusPage = {
      wiki: 'general-wiki',
      path: 'bare.md',
      layer: 'L5',
      content: '# no front matter\n',
    }

    const report = await scan([...owesNone, bare], probe())

    expect(report.pagesExamined).toBe(1)
    expect(report.withoutRecord).toBe(1)
  })

  it('stamps the run time', async () => {
    expect((await scan([], probe())).ranAt).toBe('2026-10-12T00:00:00.000Z')
  })
})
