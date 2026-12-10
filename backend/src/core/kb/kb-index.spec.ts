import { KbIndex } from './kb-index'
import type { KbChunk, KbDocument } from './kb-shape'

const chunk = (documentId: string, ordinal: number, content: string): KbChunk => ({
  id: `${documentId}#${ordinal}`,
  documentId,
  anchor: `h${ordinal}`,
  ordinal,
  content,
  tokens: content.split(' '),
  embedding: [1, 0],
})

const doc = (over: Partial<KbDocument> = {}): KbDocument => ({
  id: 'confluence:a',
  source: 'confluence',
  url: 'https://x/a',
  title: { de: 'A', en: 'A', zh: 'A' },
  sourceLang: 'en',
  contentHash: 'h1',
  sourceLastModified: '2026-06-01T00:00:00Z',
  ingestedAt: '2026-06-08T00:00:00Z',
  tombstoned: false,
  chunks: [chunk('confluence:a', 0, 'first')],
  ...over,
})

describe('KbIndex', () => {
  it('creates, then skips an unchanged upsert without bumping the version', () => {
    const index = new KbIndex()
    expect(index.upsert(doc())).toBe('created')
    const v = index.indexVersion
    expect(index.upsert(doc())).toBe('skipped')
    expect(index.indexVersion).toBe(v)
  })

  it('updates and atomically replaces the whole chunk set (no torn document)', () => {
    const index = new KbIndex()
    index.upsert(doc({ contentHash: 'h1', chunks: [chunk('confluence:a', 0, 'old')] }))
    expect(
      index.upsert(doc({ contentHash: 'h2', chunks: [chunk('confluence:a', 0, 'new')] })),
    ).toBe('updated')
    const live = index.snapshot().chunks
    expect(live).toHaveLength(1)
    expect(live[0].chunk.content).toBe('new') // never both 'old' and 'new'
  })

  // The in-memory twin of the pgvector store's chunk-write loop, and it had the same blind spot: every
  // fixture in this file (and in in-memory-kb-store.spec.ts) had exactly ONE chunk, so
  // `for (const chunk of doc.chunks)` → `doc.chunks.slice(0, 1)` survived the whole suite. In
  // production that makes only each document's first chunk searchable while `liveDocumentCount` still
  // reports a healthy corpus — so nothing degrades, nothing errors, and `index-empty` never fires
  // either. The chunks are supplied OUT of ordinal order, with ordinals that are not the array index,
  // so array position cannot stand in for `ordinal`.
  it('snapshots EVERY chunk of a multi-chunk document, each with its own ordinal', () => {
    const index = new KbIndex()
    index.upsert(
      doc({
        chunks: [chunk('confluence:a', 4, 'tail'), chunk('confluence:a', 1, 'head')],
      }),
    )
    const live = index.snapshot().chunks
    expect(live.map((c) => [c.chunk.id, c.chunk.ordinal, c.chunk.content])).toEqual([
      ['confluence:a#4', 4, 'tail'],
      ['confluence:a#1', 1, 'head'],
    ])
    expect(live.every((c) => c.document.id === 'confluence:a')).toBe(true)
  })

  it('tombstones a document — keeps the row, drops it from search, is idempotent', () => {
    const index = new KbIndex()
    index.upsert(doc())
    expect(index.tombstone('confluence:a', '2026-06-09T00:00:00Z')).toBe('tombstoned')
    expect(index.snapshot().chunks).toHaveLength(0)
    expect(index.get('confluence:a')?.tombstoned).toBe(true)
    expect(index.tombstone('confluence:a', '2026-06-09T00:00:00Z')).toBe('already-tombstoned')
    expect(index.tombstone('missing', '2026-06-09T00:00:00Z')).toBe('absent')
  })

  it('re-creates a tombstoned document on the next upsert', () => {
    const index = new KbIndex()
    index.upsert(doc())
    index.tombstone('confluence:a', '2026-06-09T00:00:00Z')
    expect(index.upsert(doc({ contentHash: 'h9' }))).toBe('created')
    expect(index.snapshot().chunks).toHaveLength(1)
  })

  it('reports asOf as the max ingestedAt across all rows', () => {
    const index = new KbIndex()
    index.upsert(doc({ id: 'confluence:a', ingestedAt: '2026-06-08T00:00:00Z' }))
    index.upsert(doc({ id: 'confluence:b', ingestedAt: '2026-06-08T06:00:00Z' }))
    expect(index.snapshot().asOf).toBe('2026-06-08T06:00:00Z')
  })

  it('freezes stored documents so a snapshot cannot be mutated through the index', () => {
    const index = new KbIndex()
    index.upsert(doc())
    const stored = index.get('confluence:a')!
    expect(Object.isFrozen(stored)).toBe(true)
  })
})
