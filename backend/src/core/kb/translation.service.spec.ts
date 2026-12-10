import { InMemoryKbStore } from './in-memory-kb-store'
import { KbIngestor } from './kb-ingestor'
import { iterate } from './source-reader'
import {
  createModelTranslator,
  splitForTranslation,
  TranslationService,
  TranslationUnavailableError,
} from './translation.service'
import type { PostgresTranslationStore, TranslationRow } from './translation-store'

// In-memory double of PostgresTranslationStore (same surface, no DB).
class FakeStore {
  rows = new Map<string, TranslationRow>()
  get(docId: string, lang: 'de' | 'zh') {
    return Promise.resolve(this.rows.get(`${docId}:${lang}`) ?? null)
  }
  upsert(row: Omit<TranslationRow, 'createdAt'>) {
    this.rows.set(`${row.docId}:${row.lang}`, { ...row, createdAt: '2026-06-10T00:00:00Z' })
    return Promise.resolve()
  }
  deleteForDoc(docId: string) {
    for (const key of [...this.rows.keys()]) {
      if (key.startsWith(`${docId}:`)) {
        this.rows.delete(key)
      }
    }
    return Promise.resolve()
  }
}

const asStore = (fake: FakeStore): PostgresTranslationStore => fake as never

// Seed a real store so contentHash is the production hash.
async function seededStore(
  docs: { id: string; markdown: string }[] = [{ id: 'gitlab:a', markdown: '# Title\n\nbody' }],
): Promise<InMemoryKbStore> {
  const store = new InMemoryKbStore()
  const reader = {
    sources: () => ['gitlab' as const],
    pull: () =>
      Promise.resolve({
        mode: 'full' as const,
        changes: iterate(
          docs.map((d) => ({
            id: d.id,
            source: 'gitlab' as const,
            url: 'u',
            sourceLang: 'en' as const,
            sourceLastModified: 't',
            title: { de: 'T', en: 'T', zh: 'T' },
            markdown: d.markdown,
          })),
        ),
        commit: () => {},
      }),
  }
  await new KbIngestor(store, reader, undefined, () => '2026-06-10T00:00:00Z').ingestAll()
  return store
}

describe('TranslationService', () => {
  it('translates on miss, caches, and serves the cache on the second call (one model call)', async () => {
    const kbStore = await seededStore()
    const store = new FakeStore()
    let calls = 0
    const svc = new TranslationService(
      kbStore,
      asStore(store),
      async () => {
        calls++
        return '译文'
      },
      'test-model',
    )
    const first = await svc.forDocument('gitlab:a', 'zh')
    expect(first).toMatchObject({ body: '译文', cached: false, model: 'test-model', lang: 'zh' })
    const second = await svc.forDocument('gitlab:a', 'zh')
    expect(second).toMatchObject({ body: '译文', cached: true })
    expect(calls).toBe(1)
  })

  it('re-translates when the document content changed (stale hash overwritten)', async () => {
    const kbStore = await seededStore([{ id: 'gitlab:a', markdown: '# v2\n\nchanged' }])
    const store = new FakeStore()
    store.rows.set('gitlab:a:zh', {
      docId: 'gitlab:a',
      lang: 'zh',
      contentHash: 'stale',
      body: '旧',
      model: 'm',
      createdAt: 't',
    })
    let calls = 0
    const svc = new TranslationService(
      kbStore,
      asStore(store),
      async () => {
        calls++
        return '新'
      },
      'm',
    )
    expect((await svc.forDocument('gitlab:a', 'zh'))?.body).toBe('新')
    expect(calls).toBe(1)
    expect(store.rows.get('gitlab:a:zh')?.body).toBe('新')
  })

  it('single-flight: two concurrent requests share one model call', async () => {
    const kbStore = await seededStore()
    let calls = 0
    let release!: (s: string) => void
    const svc = new TranslationService(
      kbStore,
      asStore(new FakeStore()),
      () => {
        calls++
        return new Promise<string>((resolve) => {
          release = resolve
        })
      },
      'm',
    )
    const a = svc.forDocument('gitlab:a', 'zh')
    const b = svc.forDocument('gitlab:a', 'zh')
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    release('一次')
    expect((await a)?.body).toBe('一次')
    expect((await b)?.body).toBe('一次')
    expect(calls).toBe(1)
  })

  it('caps concurrent model calls at maxConcurrent', async () => {
    const kbStore = await seededStore([
      { id: 'gitlab:a', markdown: '# A' },
      { id: 'gitlab:b', markdown: '# B' },
      { id: 'gitlab:c', markdown: '# C' },
    ])
    let inflight = 0
    let max = 0
    const svc = new TranslationService(
      kbStore,
      asStore(new FakeStore()),
      async () => {
        inflight++
        max = Math.max(max, inflight)
        await new Promise<void>((resolve) => setTimeout(resolve, 5))
        inflight--
        return 'x'
      },
      'm',
      2,
    )
    await Promise.all([
      svc.forDocument('gitlab:a', 'zh'),
      svc.forDocument('gitlab:b', 'zh'),
      svc.forDocument('gitlab:c', 'zh'),
    ])
    expect(max).toBeLessThanOrEqual(2)
  })

  // The cap above only ever starts its three requests in the same tick, so every acquire runs before
  // any release and the check below can't fail. The race needs a request whose acquire lands BETWEEN
  // a release and the woken waiter's resume: release() decremented `active` and resolved a waiter,
  // but the waiter only increments in a later microtask, so an acquire in the gap saw the decrement,
  // passed the check and incremented too — two model calls under a cap of one. Which microtask a
  // request's acquire lands in is decided by how many awaits it went through first, so the third
  // request is delayed by a varying number of them and every offset is tried.
  it('holds the cap when a request arrives in the gap between a release and the woken waiter', async () => {
    for (let hops = 0; hops <= 7; hops++) {
      const kbStore = await seededStore([
        { id: 'gitlab:a', markdown: '# A' },
        { id: 'gitlab:b', markdown: '# B' },
        { id: 'gitlab:c', markdown: '# C' },
      ])
      const store = new FakeStore()
      const delayed = store.get.bind(store)
      store.get = async (docId: string, lang: 'de' | 'zh') => {
        if (docId === 'gitlab:c') {
          for (let i = 0; i < hops; i++) {
            await Promise.resolve()
          }
        }
        return delayed(docId, lang)
      }
      let inflight = 0
      let max = 0
      const svc = new TranslationService(
        kbStore,
        asStore(store),
        async () => {
          inflight++
          max = Math.max(max, inflight)
          await Promise.resolve()
          inflight--
          return 'x'
        },
        'm',
        1,
      )
      await Promise.all([
        svc.forDocument('gitlab:a', 'zh'),
        svc.forDocument('gitlab:b', 'zh'),
        svc.forDocument('gitlab:c', 'zh'),
      ])
      expect({ hops, max }).toEqual({ hops, max: 1 })
    }
  })

  it('returns null for unknown documents and throws TranslationUnavailableError without a model', async () => {
    const kbStore = await seededStore()
    const none = new TranslationService(kbStore, asStore(new FakeStore()), null, 'm')
    expect(await none.forDocument('gitlab:missing', 'zh')).toBeNull()
    await expect(none.forDocument('gitlab:a', 'zh')).rejects.toThrow(TranslationUnavailableError)
  })

  it('a cached row still serves when no model is configured (read-only degradation)', async () => {
    const kbStore = await seededStore()
    const doc = (await kbStore.get('gitlab:a'))!
    const store = new FakeStore()
    store.rows.set('gitlab:a:zh', {
      docId: 'gitlab:a',
      lang: 'zh',
      contentHash: doc.contentHash,
      body: '缓存',
      model: 'm',
      createdAt: 't',
    })
    const none = new TranslationService(kbStore, asStore(store), null, 'm')
    expect((await none.forDocument('gitlab:a', 'zh'))?.body).toBe('缓存')
  })
})

describe('splitForTranslation', () => {
  it('keeps a small document as one part and splits a large one at headings under maxChars', () => {
    expect(splitForTranslation('# A\n\nshort', 1000)).toHaveLength(1)
    const big = ['# A', 'x'.repeat(600), '## B', 'y'.repeat(600)].join('\n\n')
    expect(splitForTranslation(big, 700)).toHaveLength(2)
  })

  it('falls back to the raw markdown when there are no sections', () => {
    expect(splitForTranslation('', 100)).toEqual([''])
  })
})

describe('createModelTranslator', () => {
  it('collects the token stream into a body and sends a per-language system prompt', async () => {
    const seen: { system: string; userText: string }[] = []
    const translator = createModelTranslator((input) => {
      seen.push(input)
      return (async function* () {
        yield 'Hallo '
        yield 'Welt'
      })()
    })
    expect(await translator('# Hi\n\nworld', 'de')).toBe('Hallo Welt')
    expect(seen).toHaveLength(1)
    expect(seen[0].system).toContain('German')
    expect(seen[0].userText).toContain('world')
  })

  // splitForTranslation is tested on its own above, but this translator was only ever driven with a
  // document small enough to be ONE part — so the loop over parts and the rejoin were never observed.
  // A translator that returned only the first part's output produces a truncated body that is stored
  // under the source's contentHash, which means it is a cache HIT: the truncation sticks, silently,
  // until the source document itself changes.
  it('translates every part of an oversized document and rejoins them in order', async () => {
    const section = (heading: string): string => `# ${heading}\n\n${'x'.repeat(8_000)}`
    const markdown = `${section('Alpha')}\n\n${section('Beta')}`
    const seen: string[] = []
    const translator = createModelTranslator((input) => {
      seen.push(input.userText)
      const nth = seen.length
      return (async function* () {
        yield `part-${nth}`
      })()
    })
    expect(await translator(markdown, 'zh')).toBe('part-1\n\npart-2')
    // chunkByHeading normalises the `# ` marker away, so the heading text is what identifies a part.
    expect(seen).toHaveLength(2)
    expect(seen[0]).toContain('Alpha')
    expect(seen[0]).not.toContain('Beta')
    expect(seen[1]).toContain('Beta')
    expect(seen[1]).not.toContain('Alpha')
  })
})
