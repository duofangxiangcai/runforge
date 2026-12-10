import { InMemoryKbStore } from './in-memory-kb-store'
import { MockEmbedder } from './embedding'
import { tokenize } from './embedding'
import type { KbDocument } from './kb-shape'

const embed = new MockEmbedder()

async function doc(id: string, source: string, text: string): Promise<KbDocument> {
  return {
    id,
    source,
    url: `http://x/${id}`,
    title: { de: '', en: id, zh: '' },
    sourceLang: 'en',
    contentHash: text,
    sourceLastModified: '2026-01-01',
    ingestedAt: '2026-01-02T00:00:00.000Z',
    tombstoned: false,
    chunks: [
      {
        id: `${id}#0`,
        documentId: id,
        anchor: 'A',
        ordinal: 0,
        content: text,
        tokens: tokenize(text),
        embedding: await embed.embed(text, 'passage'),
      },
    ],
  }
}

// The store's one retrieval entry point hands back candidates; these tests are about which documents
// come back, so they read the `hit` of each. Test-side projection on purpose — the store used to
// offer this as a second method and nothing in production called it.
const hitsOf = async (
  store: InMemoryKbStore,
  query: Parameters<InMemoryKbStore['searchCandidates']>[0],
  filter: Parameters<InMemoryKbStore['searchCandidates']>[1],
  limit: number,
) => (await store.searchCandidates(query, filter, limit)).map((c) => c.hit)

describe('InMemoryKbStore', () => {
  it('upserts, versions, and searches with the same results as the raw index', async () => {
    const store = new InMemoryKbStore()
    expect(await store.upsert(await doc('a', 'gitlab', 'invoice export nightly'))).toBe('created')
    expect(await store.indexVersion()).toBe(1)
    const filter = { governedSources: [], visibleDocIds: [] }
    const hits = await hitsOf(
      store,
      { tokens: tokenize('invoice'), embedding: await embed.embed('invoice', 'query'), limit: 5 },
      filter,
      5,
    )
    expect(hits.map((h) => h.via.documentId)).toEqual(['a'])
    expect(await store.asOf()).toBe('2026-01-02T00:00:00.000Z')
  })

  // The read-path "is the corpus empty" signal (design 2026-08-04 §6.1). It must count the same
  // population `liveDocuments()` lists — a tombstoned row is gone, not merely hidden — otherwise a
  // wiped corpus keeps reporting itself as populated.
  it('counts exactly the live documents, dropping tombstoned rows', async () => {
    const store = new InMemoryKbStore()
    expect(await store.liveDocumentCount()).toBe(0)

    await store.upsert(await doc('a', 'gitlab', 'invoice export'))
    await store.upsert(await doc('b', 'gitlab', 'sepa mandate'))
    expect(await store.liveDocumentCount()).toBe(2)
    expect(await store.liveDocumentCount()).toBe((await store.liveDocuments()).length)

    await store.tombstone('a', '2026-01-03T00:00:00.000Z')
    expect(await store.liveDocumentCount()).toBe(1)
    await store.tombstone('b', '2026-01-03T00:00:00.000Z')
    expect(await store.liveDocumentCount()).toBe(0)
    // …while the version keeps climbing: this is why `indexVersion === 0` alone cannot see a wipe.
    expect(await store.indexVersion()).toBeGreaterThan(0)
  })

  it('hides a governed-source doc unless its id is in visibleDocIds', async () => {
    const store = new InMemoryKbStore()
    await store.upsert(await doc('secret', 'gitlab', 'invoice export nightly'))
    const q = {
      tokens: tokenize('invoice'),
      embedding: await embed.embed('invoice', 'query'),
      limit: 5,
    }
    expect(
      await hitsOf(store, q, { governedSources: ['gitlab'], visibleDocIds: [] }, 5),
    ).toHaveLength(0)
    expect(
      await hitsOf(store, q, { governedSources: ['gitlab'], visibleDocIds: ['secret'] }, 5),
    ).toHaveLength(1)
  })

  it('carries each hit together with the full chunk text, not the snippet', async () => {
    const store = new InMemoryKbStore()
    const long = 'sepa mandate '.repeat(200) // far exceeds DEFAULT_SNIPPET_MAX
    await store.upsert(await doc('a', 'gitlab', long))
    const candidates = await store.searchCandidates(
      { tokens: tokenize('sepa'), embedding: await embed.embed('sepa', 'query'), limit: 5 },
      { governedSources: [], visibleDocIds: [] },
      5,
    )
    expect(candidates).toHaveLength(1)
    expect(candidates[0].text.length).toBeGreaterThan(candidates[0].hit.snippet.length)
    expect(candidates[0].text).toBe(long)
  })

  // The existence question the session hook asks ("does the knowledge base hold any page of this
  // wiki the caller may see"), answered without handing out the whole live index.
  describe('hasLiveDocumentWithIdPrefix', () => {
    const open = { governedSources: [], visibleDocIds: [] }

    it('answers true for a live document under the prefix, and false for another prefix', async () => {
      const store = new InMemoryKbStore()
      await store.upsert(await doc('wiki:a/b/page.md', 'gitlab', 'body'))
      expect(await store.hasLiveDocumentWithIdPrefix('wiki:a/b/', open)).toBe(true)
      expect(await store.hasLiveDocumentWithIdPrefix('wiki:a/', open)).toBe(true)
      expect(await store.hasLiveDocumentWithIdPrefix('wiki:a/bc/', open)).toBe(false)
    })

    it('does not count a tombstoned document, nor an id that is the prefix itself', async () => {
      const store = new InMemoryKbStore()
      await store.upsert(await doc('wiki:a/gone.md', 'gitlab', 'body'))
      await store.tombstone('wiki:a/gone.md', '2026-01-03T00:00:00.000Z')
      await store.upsert(await doc('wiki:b/', 'gitlab', 'body'))
      expect(await store.hasLiveDocumentWithIdPrefix('wiki:a/', open)).toBe(false)
      expect(await store.hasLiveDocumentWithIdPrefix('wiki:b/', open)).toBe(false)
    })

    it('applies the visibility filter', async () => {
      const store = new InMemoryKbStore()
      await store.upsert(await doc('wiki:a/secret.md', 'gitlab', 'body'))
      const hidden = { governedSources: ['gitlab'], visibleDocIds: [] }
      const granted = { governedSources: ['gitlab'], visibleDocIds: ['wiki:a/secret.md'] }
      expect(await store.hasLiveDocumentWithIdPrefix('wiki:a/', hidden)).toBe(false)
      expect(await store.hasLiveDocumentWithIdPrefix('wiki:a/', granted)).toBe(true)
    })
  })
})
