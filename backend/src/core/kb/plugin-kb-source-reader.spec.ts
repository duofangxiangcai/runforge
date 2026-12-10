import { toPosixPath } from '../util/posix-path'
import { PluginKbSourceReader } from './plugin-kb-source-reader'
import type { PluginKbFileSystem } from './plugin-kb-fs'
import type { PluginKb } from './plugin-kb-config'
import { isTombstone, type SourceChange, type SourceDocument } from './kb-shape'

// ts's inferred-predicate feature can't narrow `.filter((c) => !isTombstone(c))` on its own here
// (SourceDocument/SourceTombstone share no literal discriminant), so the predicate is explicit.
const isDocument = (c: SourceChange): c is SourceDocument => !isTombstone(c)

const KB: PluginKb = {
  id: 'pk',
  label: 'Paradise Knowledge',
  repoPath: '/repo',
  contentRoots: ['projects', 'topics'],
  excludeDirs: ['plugin'],
  sourceLang: 'de',
  urlBase: undefined,
  pluginId: 'pk',
  researchAgent: undefined,
  modes: ['ingested', 'cli'],
}

// In-memory fake: files keyed by absolute path → { content, mtimeMs }. listMarkdown honors excludeDirs
// and the requested root prefix.
//
// The keys below are POSIX paths, but the reader builds the root it asks for with `path.join`, which
// on Windows hands over `\\repo\\projects`. Comparing that against a POSIX key matched nothing and
// every test here saw an empty repository. Normalising the incoming root is enough: what the fake
// returns stays POSIX, and `path.relative` reads either separator on both platforms.

function fakeFs(files: Record<string, { content: string; mtimeMs: number }>): PluginKbFileSystem {
  return {
    listMarkdown: async (rawRoot, excludeDirs) => {
      const root = toPosixPath(rawRoot)
      return Object.keys(files).filter(
        (p) =>
          p.startsWith(root + '/') &&
          p.endsWith('.md') &&
          !p
            .slice(root.length + 1)
            .split('/')
            .some((seg) => excludeDirs.includes(seg)),
      )
    },
    readText: async (p) => files[p].content,
    mtimeMs: async (p) => files[p].mtimeMs,
  }
}

async function collect(pull: { changes: AsyncIterable<SourceChange> }): Promise<SourceChange[]> {
  const out: SourceChange[] = []
  for await (const c of pull.changes) {
    out.push(c)
  }
  return out
}

describe('PluginKbSourceReader', () => {
  it('lists [kb.id] as its source', () => {
    expect(new PluginKbSourceReader(KB, fakeFs({})).sources()).toEqual(['pk'])
  })

  it('full pull derives id/source/url/title/path/lang/mtime and excludes plugin/', async () => {
    const fs = fakeFs({
      '/repo/projects/paradise/abrechnung.md': {
        content: '# Abrechnung\nDer Lauf.',
        mtimeMs: 1_700_000_000_000,
      },
      '/repo/projects/plugin/skip.md': { content: '# skip', mtimeMs: 1 },
      '/repo/projects/noheading.md': { content: 'no h1 here', mtimeMs: 1_700_000_000_000 },
    })
    const reader = new PluginKbSourceReader(KB, fs)
    const pull = await reader.pull()
    expect(pull.mode).toBe('full')
    const docs = (await collect(pull)).filter(isDocument)
    const abrechnung = docs.find((d) => d.id === 'pk:projects/paradise/abrechnung')
    expect(abrechnung).toMatchObject({
      id: 'pk:projects/paradise/abrechnung',
      source: 'pk',
      url: 'file:///repo/projects/paradise/abrechnung.md',
      title: { de: 'Abrechnung', en: 'Abrechnung', zh: 'Abrechnung' },
      sourceLang: 'de',
      path: ['projects', 'paradise'],
      sourceLastModified: new Date(1_700_000_000_000).toISOString(),
    })
    expect(abrechnung?.markdown).toContain('Der Lauf.')
    // filename fallback when no H1
    expect(docs.find((d) => d.id === 'pk:projects/noheading')).toMatchObject({
      title: { de: 'noheading', en: 'noheading', zh: 'noheading' },
    })
    // excluded
    expect(docs.some((d) => d.id.includes('skip'))).toBe(false)
  })

  // Every fixture above lives under the first content root, so a reader that only ever walked
  // contentRoots[0] would look correct: the whole `topics/` tree would stop being ingested and — because
  // a full pull tombstones what it doesn't list — be tombstoned, silently.
  it('walks every content root, not just the first', async () => {
    const fs = fakeFs({
      '/repo/projects/a.md': { content: '# A', mtimeMs: 1 },
      '/repo/topics/b.md': { content: '# B', mtimeMs: 2 },
    })
    const docs = (await collect(await new PluginKbSourceReader(KB, fs).pull())).filter(isDocument)
    expect(docs.map((d) => d.id)).toEqual(['pk:projects/a', 'pk:topics/b'])
  })

  it('returns unchanged when the fingerprint (relPath|mtime) is unchanged, full when a file changes', async () => {
    const files = { '/repo/projects/a.md': { content: '# A', mtimeMs: 10 } }
    const reader = new PluginKbSourceReader(KB, fakeFs(files))
    const first = await reader.pull()
    first.commit()
    expect((await reader.pull()).mode).toBe('unchanged')
    files['/repo/projects/a.md'].mtimeMs = 20
    expect((await reader.pull()).mode).toBe('full')
  })

  it('propagates a filesystem error from pull() instead of returning an empty full listing', async () => {
    // If this silently resolved to an empty 'full' pull instead, the ingestor's tombstone derivation
    // would read it as "every document at this source was deleted" (the 2026-07-20 incident).
    const brokenFs: PluginKbFileSystem = {
      listMarkdown: async () => {
        throw Object.assign(new Error('stale file handle'), { code: 'ESTALE' })
      },
      readText: async () => '',
      mtimeMs: async () => 0,
    }
    const reader = new PluginKbSourceReader(KB, brokenFs)
    await expect(reader.pull()).rejects.toThrow('stale file handle')
  })

  it('uses urlBase when set', async () => {
    const reader = new PluginKbSourceReader(
      { ...KB, urlBase: 'https://bitbucket.example.com/x/' },
      fakeFs({ '/repo/projects/a.md': { content: '# A', mtimeMs: 1 } }),
    )
    const [doc] = (await collect(await reader.pull())).filter(isDocument)
    expect(doc.url).toBe('https://bitbucket.example.com/x/projects/a.md')
  })
})
