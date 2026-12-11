import { Logger } from '@nestjs/common'
import { MAX_CHUNK_INPUT_CHARS } from './chunking'
import { InMemoryKbStore } from './in-memory-kb-store'
import { KbIngestor, refusalResidueClause } from './kb-ingestor'
import type { EmbedKind, Embedder } from './embedding'
import type { TombstoneOutcome } from './kb-index'
import type { KbStore } from './kb-store'
import type { KbSource, SourceChange, SourceDocument } from './kb-shape'
import { iterate, MockSourceReader, type SourceReader } from './source-reader'

const at = '2026-06-08T00:00:00Z'

const sourceDoc = (over: Partial<SourceDocument> = {}): SourceDocument => ({
  id: 'confluence:a',
  source: 'confluence',
  url: 'https://x/a',
  title: { de: 'A', en: 'A', zh: 'A' },
  sourceLang: 'en',
  sourceLastModified: '2026-06-01T00:00:00Z',
  markdown: '# Title\n\nbody one\n\n## Section\n\nbody two',
  ...over,
})

const readerOf = (changes: SourceChange[], mode: 'full' | 'delta' = 'full'): SourceReader => ({
  sources: () => ['confluence'],
  pull: () => Promise.resolve({ mode, changes: iterate(changes), commit: () => {} }),
})

describe('KbIngestor', () => {
  it('builds a document — normalizes, chunks by heading and embeds each chunk', async () => {
    const ingestor = new KbIngestor(new InMemoryKbStore(), readerOf([]), undefined, () => at)
    const built = await ingestor.buildDocument(sourceDoc())
    expect(built.chunks.map((c) => c.anchor)).toEqual(['Title', 'Title#Section'])
    expect(built.ingestedAt).toBe(at)
    expect(built.contentHash).toHaveLength(8)
    expect(built.chunks[0].embedding.some((x) => x !== 0)).toBe(true)
    expect(built.chunks[0].tokens).toContain('body')
  })

  it('reports created on first ingest and skipped on an unchanged re-pull', async () => {
    const store = new InMemoryKbStore()
    const reader = readerOf([sourceDoc()])
    const ingestor = new KbIngestor(store, reader, undefined, () => at)

    const first = await ingestor.ingestAll()
    expect(first).toMatchObject({ created: 1, updated: 0, skipped: 0, tombstoned: 0 })

    const second = await ingestor.ingestAll()
    expect(second).toMatchObject({ created: 0, skipped: 1 })
    expect(second.indexVersion).toBe(first.indexVersion) // a skip does not bump the version
  })

  it('defers the index-version bump to one call per pull when the store supports it', async () => {
    const inner = new InMemoryKbStore()
    const bumpIndexVersion = jest.fn(() => Promise.resolve())
    const upsertOptions: unknown[] = []
    const store = Object.assign(Object.create(inner) as InMemoryKbStore, {
      bumpIndexVersion,
      upsert: (doc: Parameters<InMemoryKbStore['upsert']>[0], options?: unknown) => {
        upsertOptions.push(options)
        return inner.upsert(doc)
      },
    })
    const changes: SourceChange[] = ['a', 'b', 'c'].map((n) =>
      sourceDoc({ id: `confluence:${n}`, url: `https://x/${n}` }),
    )
    const ingestor = new KbIngestor(store, readerOf(changes), undefined, () => at)

    expect(await ingestor.ingestAll()).toMatchObject({ created: 3 })
    expect(upsertOptions).toEqual(Array(3).fill({ bumpVersion: false }))
    expect(bumpIndexVersion).toHaveBeenCalledTimes(1)

    await ingestor.ingestAll() // all unchanged: nothing written, nothing to bump
    expect(bumpIndexVersion).toHaveBeenCalledTimes(1)
  })

  it('isolates a failing source — one reader throwing does not abort the others or the app', async () => {
    const store = new InMemoryKbStore()
    const failing: SourceReader = {
      sources: () => ['gitlab'],
      pull: () => Promise.reject(new Error('GitLab KB source: 404 Not Found')),
    }
    const healthy = readerOf([sourceDoc()])
    const ingestor = new KbIngestor(store, [failing, healthy], undefined, () => at)

    const report = await ingestor.ingestAll() // must resolve, not throw
    expect(report.created).toBe(1) // the reachable source still ingested
  })

  it('counts an updated document when its content changes', async () => {
    const store = new InMemoryKbStore()
    let body = '# T\n\nv1'
    const reader: SourceReader = {
      sources: () => ['confluence'],
      pull: () =>
        Promise.resolve({
          mode: 'full' as const,
          changes: iterate([sourceDoc({ markdown: body })]),
          commit: () => {},
        }),
    }
    const ingestor = new KbIngestor(store, reader, undefined, () => at)
    await ingestor.ingestAll()
    body = '# T\n\nv2'
    expect(await ingestor.ingestAll()).toMatchObject({ updated: 1 })
  })

  it('applies an explicit tombstone change from a delta pull', async () => {
    const store = new InMemoryKbStore()
    const ingestor = new KbIngestor(store, readerOf([sourceDoc()]), undefined, () => at)
    await ingestor.ingestAll()

    const tombstoner = new KbIngestor(
      store,
      readerOf([{ id: 'confluence:a', source: 'confluence', deleted: true }], 'delta'),
      undefined,
      () => '2026-06-09T00:00:00Z',
    )
    expect(await tombstoner.ingestAll()).toMatchObject({ tombstoned: 1 })
    expect(await store.liveDocuments()).toHaveLength(0)
  })

  it('seeds the whole mock corpus across the four sources', async () => {
    const store = new InMemoryKbStore()
    const ingestor = new KbIngestor(store, new MockSourceReader(), undefined, () => at)
    const report = await ingestor.ingestAll()
    expect(report.created).toBe(4)
    const sources = new Set((await store.liveDocuments()).map((d) => d.source))
    expect([...sources].sort()).toEqual(['confluence', 'erpnext', 'gitlab'])
  })

  it('derives tombstones on a full pull: a live doc missing from the listing is tombstoned', async () => {
    const store = new InMemoryKbStore()
    await new KbIngestor(
      store,
      readerOf([sourceDoc({ id: 'confluence:a' }), sourceDoc({ id: 'confluence:b' })]),
      undefined,
      () => at,
    ).ingestAll()
    const second = await new KbIngestor(
      store,
      readerOf([sourceDoc({ id: 'confluence:a' })]),
      undefined,
      () => at,
    ).ingestAll()
    expect(second.tombstoned).toBe(1)
    expect((await store.get('confluence:b'))?.tombstoned).toBe(true)
  })

  it('does NOT derive tombstones from a delta pull', async () => {
    const store = new InMemoryKbStore()
    await new KbIngestor(
      store,
      readerOf([sourceDoc({ id: 'confluence:a' }), sourceDoc({ id: 'confluence:b' })]),
      undefined,
      () => at,
    ).ingestAll()
    const delta = await new KbIngestor(
      store,
      readerOf([sourceDoc({ id: 'confluence:a', markdown: '# changed' })], 'delta'),
      undefined,
      () => at,
    ).ingestAll()
    expect(delta.tombstoned).toBe(0)
    expect((await store.get('confluence:b'))?.tombstoned).toBe(false)
  })

  it('never tombstones documents of sources outside the reader scope', async () => {
    const store = new InMemoryKbStore()
    const gitlabReader: SourceReader = {
      sources: () => ['gitlab'],
      pull: () =>
        Promise.resolve({
          mode: 'full' as const,
          changes: iterate([sourceDoc({ id: 'gitlab:x', source: 'gitlab' })]),
          commit: () => {},
        }),
    }
    await new KbIngestor(store, gitlabReader, undefined, () => at).ingestAll()
    await new KbIngestor(
      store,
      readerOf([sourceDoc({ id: 'confluence:a' })]),
      undefined,
      () => at,
    ).ingestAll()
    expect((await store.get('gitlab:x'))?.tombstoned).toBe(false)
  })

  it('an unchanged pull is a no-op report', async () => {
    const reader: SourceReader = {
      sources: () => ['confluence'],
      pull: () =>
        Promise.resolve({ mode: 'unchanged' as const, changes: iterate([]), commit: () => {} }),
    }
    const report = await new KbIngestor(
      new InMemoryKbStore(),
      reader,
      undefined,
      () => at,
    ).ingestAll()
    expect(report).toMatchObject({ created: 0, updated: 0, skipped: 0, tombstoned: 0 })
  })

  const readerWith = (
    sources: KbSource[],
    changes: SourceChange[],
    mode: 'full' | 'delta' = 'full',
  ): SourceReader => ({
    sources: () => sources,
    pull: () => Promise.resolve({ mode, changes: iterate(changes), commit: () => {} }),
  })

  it('ingests multiple readers independently, each scoping tombstones to its own sources', async () => {
    const store = new InMemoryKbStore()
    const gitlab = readerWith(
      ['gitlab'],
      [
        sourceDoc({ id: 'gitlab:a', source: 'gitlab' }),
        sourceDoc({ id: 'gitlab:b', source: 'gitlab' }),
      ],
    )
    const erpnext = readerWith(['erpnext'], [sourceDoc({ id: 'erpnext:x', source: 'erpnext' })])

    const first = await new KbIngestor(store, [gitlab, erpnext], undefined, () => at).ingestAll()
    expect(first.created).toBe(3)
    expect((await store.get('gitlab:a'))?.tombstoned).toBe(false)
    expect((await store.get('erpnext:x'))?.tombstoned).toBe(false)

    // GitLab now lists only gitlab:a (gitlab:b was deleted); ERPNext still lists its doc. Only
    // gitlab:b may be tombstoned — a reader's full pull must never tombstone another reader's source.
    // (A gitlab listing that had gone completely empty is a different event now: see the wipe guard.)
    const gitlabShrunk = readerWith(['gitlab'], [sourceDoc({ id: 'gitlab:a', source: 'gitlab' })])
    const erpnextSame = readerWith(['erpnext'], [sourceDoc({ id: 'erpnext:x', source: 'erpnext' })])
    const second = await new KbIngestor(
      store,
      [gitlabShrunk, erpnextSame],
      undefined,
      () => at,
    ).ingestAll()
    expect(second.tombstoned).toBe(1)
    expect((await store.get('gitlab:b'))?.tombstoned).toBe(true)
    expect((await store.get('gitlab:a'))?.tombstoned).toBe(false)
    expect((await store.get('erpnext:x'))?.tombstoned).toBe(false)
  })

  it('accepts a single reader (array of one) — the existing call sites are unchanged', async () => {
    const store = new InMemoryKbStore()
    const report = await new KbIngestor(
      store,
      readerOf([sourceDoc()]),
      undefined,
      () => at,
    ).ingestAll()
    expect(report.created).toBe(1)
  })

  it('calls commit() after a successful pull and the onTombstone hook per tombstone', async () => {
    const store = new InMemoryKbStore()
    await new KbIngestor(
      store,
      readerOf([sourceDoc({ id: 'confluence:a' }), sourceDoc({ id: 'confluence:b' })]),
      undefined,
      () => at,
    ).ingestAll()
    let committed = false
    const ids: string[] = []
    // Lists confluence:a only, so confluence:b is derived-tombstoned. Not an empty listing: that would be
    // a 100% wipe, which the guard refuses (and a refused pull deliberately does NOT commit).
    const reader: SourceReader = {
      sources: () => ['confluence'],
      pull: () =>
        Promise.resolve({
          mode: 'full' as const,
          changes: iterate([sourceDoc({ id: 'confluence:a' })]),
          commit: () => {
            committed = true
          },
        }),
    }
    await new KbIngestor(
      store,
      reader,
      undefined,
      () => at,
      (id) => ids.push(id),
    ).ingestAll()
    expect(committed).toBe(true)
    expect(ids).toEqual(['confluence:b'])
  })

  it('bounds concurrent embed calls per document (never floods the embedder)', async () => {
    let inFlight = 0
    let maxInFlight = 0
    const trackingEmbedder: Embedder = {
      dimension: 4,
      async embed(_text: string, _kind: EmbedKind): Promise<number[]> {
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise((r) => setTimeout(r, 1))
        inFlight--
        return [0, 0, 0, 0]
      },
    }
    // 20 headings -> 20 small (unsplit) raw chunks, all eligible to embed concurrently.
    const markdown = Array.from({ length: 20 }, (_, i) => `# H${i}\n\nbody ${i}`).join('\n\n')
    const ingestor = new KbIngestor(new InMemoryKbStore(), readerOf([]), trackingEmbedder, () => at)
    const built = await ingestor.buildDocument(sourceDoc({ markdown }))
    expect(built.chunks).toHaveLength(20)
    expect(maxInFlight).toBeLessThanOrEqual(4)
  })

  // The 2026-07-17 zero-norm regression, guarded at the CALL SITE. `boundChunkSize` has thorough tests
  // of its own in chunking.spec.ts, but nothing asserted that `buildDocument` CALLS it — deleting the
  // call and chunking straight from `chunkByHeading` left the whole suite green, and so did dropping
  // the `EMBED_PASSAGE_PREFIX_OVERHEAD_CHARS` term from its reserve.
  //
  // The observable is the exact string TEI ends up seeing — `'passage: '` + whatever the embedder was
  // handed — because the 512-token limit applies to that, not to the chunk's `content`. Over the limit
  // TEI answers non-2xx, TeiEmbedder substitutes a zero vector, and the chunk becomes permanently
  // unretrievable while every ingest report says the document was written fine.
  it('bounds what actually reaches the embedder, instruction prefix and title line included', async () => {
    const sent: string[] = []
    const recording: Embedder = {
      dimension: 4,
      async embed(text: string, _kind: EmbedKind): Promise<number[]> {
        sent.push(text)
        return [0, 0, 0, 0]
      },
    }
    // ONE oversized section, and deliberately one unbroken run: no paragraph or sentence boundary to
    // split on, so boundChunkSize is forced onto its hard character slice and every piece lands
    // exactly ON the budget. A fixture that splits on punctuation leaves pieces short of the budget,
    // and the missing 10-char prefix reserve would then hide inside the slack.
    const body = 'x'.repeat(2000)
    const ingestor = new KbIngestor(new InMemoryKbStore(), readerOf([]), recording, () => at)
    const built = await ingestor.buildDocument(sourceDoc({ markdown: `# Big\n\n${body}` }))

    // Anti-vacuity: the fixture really was oversized, so the bound really was exercised. Without this
    // the assertion below would pass on any short document.
    expect(built.chunks.length).toBeGreaterThan(1)
    expect(sent).toHaveLength(built.chunks.length)
    for (const text of sent) {
      expect(`passage: ${text}`.length).toBeLessThanOrEqual(MAX_CHUNK_INPUT_CHARS)
    }
    // …and nothing was dropped to get under the bound (splitting, never truncating). `toContain`
    // rather than `toBe` because the section's heading text rides in the first chunk's content.
    expect(built.chunks.map((c) => c.content).join('')).toContain(body)
  })
})

// ── the ingest-side wipe guard (design 2026-08-04 §6.1, human ruling 2026-08-04).
//
// `pull.mode === 'full'` used to be taken as authoritative without qualification, so a successful but
// EMPTY upstream listing — a mis-set branch/space/project, a revoked permission, a 200 with an empty
// page during an incident — tombstoned every document the reader owned, bumped the index version and
// reported an ordinary refresh. Round 1 made that visible at query time (`index-empty`); this refuses
// to do it in the first place.
describe('KbIngestor: the full-pull wipe guard', () => {
  const readerWith = (
    sources: KbSource[],
    changes: SourceChange[],
    mode: 'full' | 'delta' = 'full',
  ): SourceReader => ({
    sources: () => sources,
    pull: () => Promise.resolve({ mode, changes: iterate(changes), commit: () => {} }),
  })

  const seedTwo = async (store: InMemoryKbStore) =>
    new KbIngestor(
      store,
      readerOf([sourceDoc({ id: 'confluence:a' }), sourceDoc({ id: 'confluence:b' })]),
      undefined,
      () => at,
    ).ingestAll()

  // A pull that lists nothing while the reader owns documents. This is the measured production
  // failure: versionBefore=4 → versionAfter=8, live=0, hits=0, and not one error anywhere.
  it('refuses an empty listing that would tombstone the reader’s whole corpus', async () => {
    const store = new InMemoryKbStore()
    await seedTwo(store)
    const versionBefore = await store.indexVersion()
    let committed = false
    const empty: SourceReader = {
      sources: () => ['confluence'],
      pull: () =>
        Promise.resolve({
          mode: 'full' as const,
          changes: iterate([]),
          commit: () => {
            committed = true
          },
        }),
    }

    const report = await new KbIngestor(store, empty, undefined, () => at).ingestAll()

    expect(report.tombstoned).toBe(0)
    expect(report.refusals).toEqual([
      {
        sources: ['confluence'],
        liveDocuments: 2,
        rolledBack: 0,
        explicitlyTombstoned: 0,
        outOfScopeUpdates: 0,
      },
    ])
    expect(await store.liveDocumentCount()).toBe(2)
    expect(await store.indexVersion()).toBe(versionBefore)
    // The reader's fingerprints must NOT advance, or the next pull would treat the bad listing as
    // applied and the corpus would only be one incremental delta away from the same wipe.
    expect(committed).toBe(false)
  })

  // The listing is not empty — it is full of somebody else's documents, which is what a mis-set
  // branch/space/project actually returns. Measuring the doom against the post-pull index would let
  // those freshly created rows launder the destruction of everything that came before.
  it('refuses a listing that renewed nothing, even though it created new documents', async () => {
    const store = new InMemoryKbStore()
    await seedTwo(store)
    const wrongBranch = readerOf([
      sourceDoc({ id: 'confluence:x' }),
      sourceDoc({ id: 'confluence:y' }),
      sourceDoc({ id: 'confluence:z' }),
    ])

    const report = await new KbIngestor(store, wrongBranch, undefined, () => at).ingestAll()

    expect(report.refusals).toEqual([
      {
        sources: ['confluence'],
        liveDocuments: 2,
        rolledBack: 3,
        explicitlyTombstoned: 0,
        outOfScopeUpdates: 0,
      },
    ])
    expect((await store.get('confluence:a'))?.tombstoned).toBe(false)
    expect((await store.get('confluence:b'))?.tombstoned).toBe(false)
  })

  // The guard is about DERIVED deletion. One renewed document is enough evidence that the listing is
  // really this source's, so an ordinary deletion still goes through.
  it('does not refuse when the listing renewed at least one document', async () => {
    const store = new InMemoryKbStore()
    await seedTwo(store)
    const report = await new KbIngestor(
      store,
      readerOf([sourceDoc({ id: 'confluence:a' })]),
      undefined,
      () => at,
    ).ingestAll()
    expect(report.refusals).toEqual([])
    expect(report.tombstoned).toBe(1)
    expect((await store.get('confluence:b'))?.tombstoned).toBe(true)
  })

  // A reader with nothing live yet has nothing to lose: its first ingest must not be blocked, and
  // neither must a first ingest that legitimately delivers nothing at all.
  it('never blocks a reader that had no live documents to begin with', async () => {
    const store = new InMemoryKbStore()
    const first = await new KbIngestor(
      store,
      readerOf([sourceDoc({ id: 'confluence:a' })]),
      undefined,
      () => at,
    ).ingestAll()
    expect(first.refusals).toEqual([])
    expect(first.created).toBe(1)

    const emptyStore = new InMemoryKbStore()
    const emptyFirst = await new KbIngestor(
      emptyStore,
      readerOf([]),
      undefined,
      () => at,
    ).ingestAll()
    expect(emptyFirst.refusals).toEqual([])
  })

  // The false-positive half: a guard that trips on ordinary refreshes gets overridden permanently,
  // which is the same as not having it.
  it('stays out of the way of a healthy re-pull', async () => {
    const store = new InMemoryKbStore()
    await seedTwo(store)
    const again = await new KbIngestor(
      store,
      readerOf([sourceDoc({ id: 'confluence:a' }), sourceDoc({ id: 'confluence:b' })]),
      undefined,
      () => at,
    ).ingestAll()
    expect(again.refusals).toEqual([])
    expect(again.skipped).toBe(2)
    expect(again.tombstoned).toBe(0)
  })

  // A delta pull never derives deletions, so there is nothing here for the guard to refuse.
  it('never refuses a delta pull, whatever it contains', async () => {
    const store = new InMemoryKbStore()
    await seedTwo(store)
    const report = await new KbIngestor(
      store,
      readerOf([], 'delta'),
      undefined,
      () => at,
    ).ingestAll()
    expect(report.refusals).toEqual([])
    expect(report.tombstoned).toBe(0)
  })

  // An explicit `deleted: true` for every document is the source AFFIRMING the deletion, not the
  // ingestor inferring it from absence — only the inference can be an artefact of a broken upstream.
  it('does not refuse an explicit all-deletions listing', async () => {
    const store = new InMemoryKbStore()
    await seedTwo(store)
    const report = await new KbIngestor(
      store,
      readerOf([
        { id: 'confluence:a', source: 'confluence', deleted: true },
        { id: 'confluence:b', source: 'confluence', deleted: true },
      ]),
      undefined,
      () => at,
    ).ingestAll()
    expect(report.refusals).toEqual([])
    expect(report.tombstoned).toBe(2)
    expect(await store.liveDocumentCount()).toBe(0)
  })

  // Reported and skipped, not aborting: a wrong Confluence space id must not stop GitLab refreshing.
  it('one refused reader does not stop the others', async () => {
    const store = new InMemoryKbStore()
    await new KbIngestor(
      store,
      readerWith(['confluence'], [sourceDoc({ id: 'confluence:a' })]),
      undefined,
      () => at,
    ).ingestAll()

    const report = await new KbIngestor(
      store,
      [
        readerWith(['confluence'], []),
        readerWith(['gitlab'], [sourceDoc({ id: 'gitlab:new', source: 'gitlab' })]),
      ],
      undefined,
      () => at,
    ).ingestAll()

    expect(report.refusals).toEqual([
      {
        sources: ['confluence'],
        liveDocuments: 1,
        rolledBack: 0,
        explicitlyTombstoned: 0,
        outOfScopeUpdates: 0,
      },
    ])
    expect(report.created).toBe(1) // the healthy reader still ingested
    expect((await store.get('confluence:a'))?.tombstoned).toBe(false)
  })

  // Skipping is only safe because it is loud. A refusal must not land in the same `logger.warn` that
  // an ordinary source outage does — it is a different event and it needs a different severity.
  it('logs the refusal at ERROR, naming the source and the way out', async () => {
    const errors: string[] = []
    const spy = jest.spyOn(Logger.prototype, 'error').mockImplementation((m) => {
      errors.push(String(m))
    })
    const store = new InMemoryKbStore()
    await seedTwo(store)
    await new KbIngestor(store, readerOf([]), undefined, () => at).ingestAll()
    spy.mockRestore()

    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain("'confluence'")
    expect(errors[0]).toContain('KB_ALLOW_FULL_WIPE_SOURCES')
  })

  it('an ordinary source outage still takes the warn path, and reports no refusal', async () => {
    const warns: string[] = []
    const spy = jest.spyOn(Logger.prototype, 'warn').mockImplementation((m) => {
      warns.push(String(m))
    })
    const failing: SourceReader = {
      sources: () => ['gitlab'],
      pull: () => Promise.reject(new Error('GitLab KB source: 404 Not Found')),
    }
    const report = await new KbIngestor(
      new InMemoryKbStore(),
      failing,
      undefined,
      () => at,
    ).ingestAll()
    spy.mockRestore()

    expect(report.refusals).toEqual([])
    expect(warns.join('\n')).toContain('404 Not Found')
  })

  // ── the override (accepted cost of the ruling: emptying a source on purpose now needs one).
  it('the override lets the wipe through, and says so in the log', async () => {
    const warns: string[] = []
    const spy = jest.spyOn(Logger.prototype, 'warn').mockImplementation((m) => {
      warns.push(String(m))
    })
    const store = new InMemoryKbStore()
    await seedTwo(store)
    const report = await new KbIngestor(store, readerOf([]), undefined, () => at, undefined, [
      'confluence',
    ]).ingestAll()
    spy.mockRestore()

    expect(report.refusals).toEqual([])
    expect(report.tombstoned).toBe(2)
    expect(await store.liveDocumentCount()).toBe(0)
    // Announced when the ingestor is built (so a leftover value is visible on every refresh) AND at
    // the wipe it permits.
    expect(
      warns.filter((w) => w.includes('KB_ALLOW_FULL_WIPE_SOURCES is set for [confluence]')),
    ).toHaveLength(1)
    expect(warns.filter((w) => w.includes('FULL WIPE ALLOWED'))).toHaveLength(1)
  })

  it('the override is per source: naming one does not authorise wiping another', async () => {
    const store = new InMemoryKbStore()
    await seedTwo(store)
    const report = await new KbIngestor(store, readerOf([]), undefined, () => at, undefined, [
      'gitlab',
    ]).ingestAll()
    expect(report.refusals).toEqual([
      {
        sources: ['confluence'],
        liveDocuments: 2,
        rolledBack: 0,
        explicitlyTombstoned: 0,
        outOfScopeUpdates: 0,
      },
    ])
    expect(await store.liveDocumentCount()).toBe(2)
  })

  // A multi-source reader tombstones across its whole scope, so a partial allowlist must not let it
  // through — otherwise naming the harmless source would authorise wiping the one nobody listed.
  it('a multi-source reader needs every one of its sources allowed', async () => {
    const store = new InMemoryKbStore()
    await new KbIngestor(
      store,
      readerWith(
        ['confluence', 'gitlab'],
        [sourceDoc({ id: 'confluence:a' }), sourceDoc({ id: 'gitlab:a', source: 'gitlab' })],
      ),
      undefined,
      () => at,
    ).ingestAll()

    const partial = await new KbIngestor(
      store,
      readerWith(['confluence', 'gitlab'], []),
      undefined,
      () => at,
      undefined,
      ['confluence'],
    ).ingestAll()
    expect(partial.refusals).toEqual([
      {
        sources: ['confluence', 'gitlab'],
        liveDocuments: 2,
        rolledBack: 0,
        explicitlyTombstoned: 0,
        outOfScopeUpdates: 0,
      },
    ])

    const both = await new KbIngestor(
      store,
      readerWith(['confluence', 'gitlab'], []),
      undefined,
      () => at,
      undefined,
      ['confluence', 'gitlab'],
    ).ingestAll()
    expect(both.tombstoned).toBe(2)
  })
})

// ── the refusal must survive the NEXT cycle (fix round 3).
//
// Every test above drives the ingestor ONCE, and that is exactly why the guard shipped broken: the
// refusal ran AFTER the streaming loop had already persisted the bad listing, and `created` is a fresh
// Set per pull. So on cycle 2 the wrong branch's documents were no longer `created` but pre-existing
// AND renewed, `doomed.length !== preExisting.length`, the guard returned, and the sweep tombstoned the
// real corpus — with no ERROR anywhere, and with round 1's `index-empty` backstop blind to it because
// the corpus was not empty, it was somebody else's. ONE bogus document was enough. The delay was also
// short and self-triggering: an operator who saw the ERROR and pressed Refresh caused the wipe.
//
// So the contract is not "refuse", it is "refuse REPRODUCIBLY": a refused pull must leave the live set
// as it was, which means undoing its own writes. These tests drive ONE ingestor instance — the
// production shape, since RefreshQueue holds one — for at least two cycles.
describe('KbIngestor: a refusal is idempotent across refresh cycles', () => {
  const at2 = '2026-06-09T00:00:00Z'

  // A reader whose listing is whatever `listing` currently holds — one instance, pulled repeatedly,
  // the way a scheduled refresh actually re-lists the same broken upstream.
  const restatingReader = (listing: () => SourceChange[]) => {
    let commits = 0
    const reader: SourceReader = {
      sources: () => ['confluence'],
      pull: () =>
        Promise.resolve({
          mode: 'full' as const,
          changes: iterate(listing()),
          commit: () => {
            commits++
          },
        }),
    }
    return { reader, commits: () => commits }
  }

  const seedTwo = async (store: InMemoryKbStore) =>
    new KbIngestor(
      store,
      readerOf([sourceDoc({ id: 'confluence:a' }), sourceDoc({ id: 'confluence:b' })]),
      undefined,
      () => at,
    ).ingestAll()

  const captureErrors = () => {
    const errors: string[] = []
    const spy = jest.spyOn(Logger.prototype, 'error').mockImplementation((m) => {
      errors.push(String(m))
    })
    return { errors, restore: () => spy.mockRestore() }
  }

  it('refuses a wrong-branch listing on EVERY cycle, not just the first', async () => {
    const store = new InMemoryKbStore()
    await seedTwo(store)
    const log = captureErrors()
    // The measured production shape: the listing is not empty, it is full of another branch's
    // documents. One bogus document was enough to defeat the original guard on cycle 2.
    const wrongBranch = restatingReader(() => [
      sourceDoc({ id: 'confluence:x' }),
      sourceDoc({ id: 'confluence:y' }),
      sourceDoc({ id: 'confluence:z' }),
    ])
    const ingestor = new KbIngestor(store, wrongBranch.reader, undefined, () => at2)

    const cycle1 = await ingestor.ingestAll()
    const cycle2 = await ingestor.ingestAll()
    const cycle3 = await ingestor.ingestAll()
    log.restore()

    const refusal = [
      {
        sources: ['confluence'],
        liveDocuments: 2,
        rolledBack: 3,
        explicitlyTombstoned: 0,
        outOfScopeUpdates: 0,
      },
    ]
    expect(cycle1.refusals).toEqual(refusal)
    expect(cycle2.refusals).toEqual(refusal) // the cycle that used to wipe the corpus in silence
    expect(cycle3.refusals).toEqual(refusal)
    expect([cycle1.tombstoned, cycle2.tombstoned, cycle3.tombstoned]).toEqual([0, 0, 0])
    // One ERROR per cycle — the operator is told again, every time, not once and then never.
    expect(log.errors).toHaveLength(3)
    // The real corpus is untouched throughout, and the bad listing never became the corpus.
    expect((await store.get('confluence:a'))?.tombstoned).toBe(false)
    expect((await store.get('confluence:b'))?.tombstoned).toBe(false)
    expect(await store.liveDocumentCount()).toBe(2)
    expect(wrongBranch.commits()).toBe(0)
  })

  it('rolls back what the refused listing wrote, so it is never left live or searchable', async () => {
    const store = new InMemoryKbStore()
    await seedTwo(store)
    const tombstoned: string[] = []
    const ingestor = new KbIngestor(
      store,
      readerOf([sourceDoc({ id: 'confluence:x' })]),
      undefined,
      () => at2,
      (id) => tombstoned.push(id),
    )

    const report = await ingestor.ingestAll()

    expect(report.refusals).toEqual([
      {
        sources: ['confluence'],
        liveDocuments: 2,
        rolledBack: 1,
        explicitlyTombstoned: 0,
        outOfScopeUpdates: 0,
      },
    ])
    // Created during the streaming loop, then undone before the refusal left the ingestor. Left live
    // it would answer queries with another branch's content while `degraded` stayed empty.
    expect((await store.get('confluence:x'))?.tombstoned).toBe(true)
    expect((await store.liveDocuments()).map((d) => d.id).sort()).toEqual([
      'confluence:a',
      'confluence:b',
    ])
    // Translation-cache hygiene still fires: the loop yields to the event loop between documents, so a
    // concurrent read really could have seen this row.
    expect(tombstoned).toEqual(['confluence:x'])
    // NOT counted as a deletion — `tombstoned: 1` on a refused pull would read as "one document was
    // deleted at the source", which is the opposite of what happened.
    expect(report.tombstoned).toBe(0)
  })

  // A store that accepts writes but reports every tombstone as a no-op — a concurrent writer, or a
  // backend that lost the row between the upsert and the rollback. Delegation is explicit so the
  // compiler keeps this honest if `KbStore` grows a method.
  const withTombstoneOutcome = (inner: InMemoryKbStore, outcome: TombstoneOutcome): KbStore => ({
    upsert: (d) => inner.upsert(d),
    tombstone: async () => outcome,
    get: (id) => inner.get(id),
    liveDocuments: () => inner.liveDocuments(),
    liveDocumentCount: () => inner.liveDocumentCount(),
    hasLiveDocumentWithIdPrefix: (prefix, filter) =>
      inner.hasLiveDocumentWithIdPrefix(prefix, filter),
    indexVersion: () => inner.indexVersion(),
    asOf: () => inner.asOf(),
    searchCandidates: (q, f, l) => inner.searchCandidates(q, f, l),
  })

  it('reports only the rows it actually rolled back, not the ones it tried to', async () => {
    const inner = new InMemoryKbStore()
    await seedTwo(inner)
    const tombstoned: string[] = []
    const report = await new KbIngestor(
      withTombstoneOutcome(inner, 'already-tombstoned'),
      readerOf([sourceDoc({ id: 'confluence:x' })]),
      undefined,
      () => at2,
      (id) => tombstoned.push(id),
    ).ingestAll()

    // `rolledBack` is quoted back to the operator in the ERROR message, so a rollback that did nothing
    // must not be reported as one — an undo that silently failed is worth knowing about.
    expect(report.refusals).toEqual([
      {
        sources: ['confluence'],
        liveDocuments: 2,
        rolledBack: 0,
        explicitlyTombstoned: 0,
        outOfScopeUpdates: 0,
      },
    ])
    expect(tombstoned).toEqual([])
  })

  it('a literally empty listing is refused on every cycle too', async () => {
    const store = new InMemoryKbStore()
    await seedTwo(store)
    const log = captureErrors()
    const empty = restatingReader(() => [])
    const ingestor = new KbIngestor(store, empty.reader, undefined, () => at2)

    const cycle1 = await ingestor.ingestAll()
    const cycle2 = await ingestor.ingestAll()
    log.restore()

    const refusal = [
      {
        sources: ['confluence'],
        liveDocuments: 2,
        rolledBack: 0,
        explicitlyTombstoned: 0,
        outOfScopeUpdates: 0,
      },
    ]
    expect(cycle1.refusals).toEqual(refusal)
    expect(cycle2.refusals).toEqual(refusal)
    expect(log.errors).toHaveLength(2)
    expect(await store.liveDocumentCount()).toBe(2)
  })

  it('recovers by itself once the upstream is fixed — a refusal is not a latch', async () => {
    const store = new InMemoryKbStore()
    await seedTwo(store)
    const log = captureErrors()
    let listing: SourceChange[] = [
      sourceDoc({ id: 'confluence:x' }),
      sourceDoc({ id: 'confluence:y' }),
    ]
    const flaky = restatingReader(() => listing)
    const ingestor = new KbIngestor(store, flaky.reader, undefined, () => at2)

    await ingestor.ingestAll()
    await ingestor.ingestAll()
    // The operator fixes the branch: the listing is this source's again, minus one really-deleted doc.
    listing = [sourceDoc({ id: 'confluence:a' })]
    const healed = await ingestor.ingestAll()
    log.restore()

    expect(healed.refusals).toEqual([])
    expect(healed.tombstoned).toBe(1)
    expect((await store.get('confluence:b'))?.tombstoned).toBe(true)
    expect(flaky.commits()).toBe(1) // only the healthy pull advanced the reader's fingerprints
    expect(log.errors).toHaveLength(2) // and no further ERROR once it is healthy
  })

  it('a healthy re-pull is still healthy on the second and third cycle', async () => {
    const store = new InMemoryKbStore()
    await seedTwo(store)
    const healthy = restatingReader(() => [
      sourceDoc({ id: 'confluence:a' }),
      sourceDoc({ id: 'confluence:b' }),
    ])
    const ingestor = new KbIngestor(store, healthy.reader, undefined, () => at2)

    for (let cycle = 1; cycle <= 3; cycle++) {
      const report = await ingestor.ingestAll()
      expect(report.refusals).toEqual([])
      expect(report.tombstoned).toBe(0)
    }
    expect(await store.liveDocumentCount()).toBe(2)
    expect(healthy.commits()).toBe(3)
  })

  it('the override still lets the wipe through on the cycle after a rolled-back one', async () => {
    const store = new InMemoryKbStore()
    await seedTwo(store)
    const empty = restatingReader(() => [])
    const log = captureErrors()
    await new KbIngestor(store, empty.reader, undefined, () => at2).ingestAll()
    log.restore()
    // Same store, same listing, now with the escape hatch named — the guard must not have latched
    // anything that outlives the process's own config.
    const allowed = await new KbIngestor(store, empty.reader, undefined, () => at2, undefined, [
      'confluence',
    ]).ingestAll()
    expect(allowed.refusals).toEqual([])
    expect(allowed.tombstoned).toBe(2)
    expect(await store.liveDocumentCount()).toBe(0)
  })
})

// Round 4. Everything a refusal claims about itself, checked against what it actually did. The guard
// itself was proven in the block above; these are the four ways it was still misreporting.
describe('KbIngestor: a refusal tells the truth about what it changed', () => {
  const at2 = '2026-06-09T00:00:00Z'

  const seedTwo = async (store: InMemoryKbStore) =>
    new KbIngestor(
      store,
      readerOf([sourceDoc({ id: 'confluence:a' }), sourceDoc({ id: 'confluence:b' })]),
      undefined,
      () => at,
    ).ingestAll()

  const captureErrors = () => {
    const errors: string[] = []
    const spy = jest.spyOn(Logger.prototype, 'error').mockImplementation((m) => {
      errors.push(String(m))
    })
    return { errors, restore: () => spy.mockRestore() }
  }

  // The counters are read by an operator (the RefreshQueue summary) and by a machine
  // (GET /api/kb/refresh/status). Leaving `created` standing made a refused pull log
  // "ERROR … Nothing was changed" and, one line later, "KB ingest: 3 created" — the ERROR was right
  // and the summary contradicted it.
  it('un-counts the documents it rolled back, so the summary agrees with the ERROR', async () => {
    const store = new InMemoryKbStore()
    await seedTwo(store)
    const log = captureErrors()
    const report = await new KbIngestor(
      store,
      readerOf([
        sourceDoc({ id: 'confluence:x' }),
        sourceDoc({ id: 'confluence:y' }),
        sourceDoc({ id: 'confluence:z' }),
      ]),
      undefined,
      () => at2,
    ).ingestAll()
    log.restore()

    expect(report.refusals[0].rolledBack).toBe(3) // three were written…
    expect(report.created).toBe(0) // …and none of the three is still there to count
    expect(report.updated).toBe(0)
    expect(report.tombstoned).toBe(0)
    // The condition kb.module.ts's RefreshQueue uses to decide whether to print a success summary at
    // all — a refused pull must not satisfy it.
    expect(report.created).toBeFalsy()
    expect(report.updated).toBeFalsy()
    expect(report.tombstoned).toBeFalsy()
  })

  // The exact half of the same fix: `-= rolledBack`, not `-= created.size`. A row whose rollback came
  // back 'already-tombstoned' is still live, and un-counting it would replace one wrong number with
  // another, in the direction that hides a failed undo.
  it('keeps counting a document whose rollback did NOT take effect', async () => {
    const inner = new InMemoryKbStore()
    await seedTwo(inner)
    const store: KbStore = {
      upsert: (d) => inner.upsert(d),
      tombstone: async () => 'already-tombstoned' as TombstoneOutcome,
      get: (id) => inner.get(id),
      liveDocuments: () => inner.liveDocuments(),
      liveDocumentCount: () => inner.liveDocumentCount(),
      hasLiveDocumentWithIdPrefix: (prefix, filter) =>
        inner.hasLiveDocumentWithIdPrefix(prefix, filter),
      indexVersion: () => inner.indexVersion(),
      asOf: () => inner.asOf(),
      searchCandidates: (q, f, l) => inner.searchCandidates(q, f, l),
    }
    const log = captureErrors()
    const report = await new KbIngestor(
      store,
      readerOf([sourceDoc({ id: 'confluence:x' })]),
      undefined,
      () => at2,
    ).ingestAll()
    log.restore()

    expect(report.refusals[0].rolledBack).toBe(0)
    expect(report.created).toBe(1)
    expect((await inner.get('confluence:x'))?.tombstoned).toBe(false) // still live — hence still counted
  })

  // The refusal message used to state flatly that "No pre-existing document was tombstoned … the
  // corpus is exactly as it was before the pull". A listing carrying an explicit `deleted: true` for a
  // document we already had makes that false: the loop applies that tombstone before the guard ever
  // runs, and no rollback exists for it. Unreachable from today's five readers (all `mode: 'full'`,
  // none emitting `deleted`), which is precisely the argument this guard's own worstDegraded fix
  // rejected — so it is reported, not assumed away.
  it('reports — and does not deny — an explicit tombstone the refused listing already applied', async () => {
    const store = new InMemoryKbStore()
    await new KbIngestor(
      store,
      readerOf([
        sourceDoc({ id: 'confluence:a' }),
        sourceDoc({ id: 'confluence:b' }),
        sourceDoc({ id: 'confluence:c' }),
      ]),
      undefined,
      () => at,
    ).ingestAll()
    const log = captureErrors()

    const report = await new KbIngestor(
      store,
      readerOf([
        { id: 'confluence:c', source: 'confluence', deleted: true },
        sourceDoc({ id: 'confluence:x' }),
      ]),
      undefined,
      () => at2,
    ).ingestAll()
    log.restore()

    expect(report.refusals).toEqual([
      {
        sources: ['confluence'],
        liveDocuments: 2,
        rolledBack: 1,
        explicitlyTombstoned: 1,
        outOfScopeUpdates: 0,
      },
    ])
    // It really is gone, and it really is counted as a deletion — that one DID happen.
    expect((await store.get('confluence:c'))?.tombstoned).toBe(true)
    expect(report.tombstoned).toBe(1)
    // …while everything the refusal was about is untouched, and the listing's own write is undone.
    expect((await store.liveDocuments()).map((d) => d.id).sort()).toEqual([
      'confluence:a',
      'confluence:b',
    ])

    const [message] = log.errors
    expect(message).toContain('1 document(s) that this same listing explicitly marked deleted')
    expect(message).toContain('were NOT restored')
    expect(message).not.toContain('The corpus is exactly as it was before the pull.')
  })

  // The second thing a refusal cannot undo, and the one round 4 still denied. A change whose `source`
  // is outside the reader's own `sources()` is applied like any other; landing on a document we already
  // had makes it an in-place `updated`, which `rollBack` cannot reach (it only re-tombstones what this
  // pull CREATED) and `report.created -= rolledBack` does not un-count. The code even reasoned that the
  // write "really did persist" — three lines above a message that said the corpus was untouched.
  it('reports — and does not deny — an out-of-scope update the refused listing already applied', async () => {
    const store = new InMemoryKbStore()
    const foreign = (markdown: string): SourceDocument =>
      sourceDoc({ id: 'gitlab:g', source: 'gitlab', markdown })
    const readerOverGitlab: SourceReader = {
      sources: () => ['gitlab'],
      pull: () =>
        Promise.resolve({
          mode: 'full' as const,
          changes: iterate([foreign('# T\n\nversion one')]),
          commit: () => {},
        }),
    }
    await new KbIngestor(store, readerOverGitlab, undefined, () => at).ingestAll()
    await seedTwo(store)
    const log = captureErrors()

    // An 'confluence' reader that renews none of its own documents and rewrites a 'gitlab' one.
    const report = await new KbIngestor(
      store,
      readerOf([foreign('# T\n\nversion two'), sourceDoc({ id: 'confluence:x' })]),
      undefined,
      () => at2,
    ).ingestAll()
    log.restore()

    expect(report.refusals).toEqual([
      {
        sources: ['confluence'],
        liveDocuments: 2,
        rolledBack: 1,
        explicitlyTombstoned: 0,
        outOfScopeUpdates: 1,
      },
    ])
    // The write persisted and stays counted — undoing an in-place update is impossible through the
    // port (there is no previous version to restore), so the only honest move is to say so.
    expect(report.updated).toBe(1)
    expect((await store.get('gitlab:g'))?.chunks[0].content).toContain('version two')
    // …while the 'confluence' documents the refusal is about are untouched and the listing's own creation
    // is undone.
    expect((await store.liveDocuments()).map((d) => d.id).sort()).toEqual([
      'confluence:a',
      'confluence:b',
      'gitlab:g',
    ])

    const [message] = log.errors
    expect(message).toContain("1 document(s) whose source lies OUTSIDE this reader's own sources()")
    expect(message).toContain('were NOT rolled back')
    expect(message).not.toContain('The corpus is exactly as it was before the pull.')
  })

  // A `skipped` out-of-scope change needs no confession: a skip writes nothing. The distinction matters
  // because the refusal counts `updated` alone — counting `updated + skipped` would manufacture a
  // warning about a corpus change that never happened.
  it('says nothing changed when the out-of-scope change was a SKIP, not a write', async () => {
    const store = new InMemoryKbStore()
    const foreign = sourceDoc({ id: 'gitlab:g', source: 'gitlab' })
    const readerOverGitlab: SourceReader = {
      sources: () => ['gitlab'],
      pull: () =>
        Promise.resolve({ mode: 'full' as const, changes: iterate([foreign]), commit: () => {} }),
    }
    await new KbIngestor(store, readerOverGitlab, undefined, () => at).ingestAll()
    await seedTwo(store)
    const log = captureErrors()

    const report = await new KbIngestor(
      store,
      readerOf([foreign]), // byte-identical → 'skipped'
      undefined,
      () => at2,
    ).ingestAll()
    log.restore()

    expect(report.skipped).toBe(1)
    expect(report.refusals[0].outOfScopeUpdates).toBe(0)
    expect(log.errors[0]).toContain('The corpus is exactly as it was before the pull.')
  })

  // Both residue numbers are this READER's delta, not the run's running total — `report` is shared
  // across readers, so a healthy reader's legitimate work must not be charged to a later reader's
  // refusal. With a single reader the delta and the total are the same number, which is exactly why
  // every test above passes either way: `report.updated - updatedBefore` → `report.updated` and
  // `report.tombstoned - tombstonedBefore` → `report.tombstoned` both survived the whole suite until
  // this test existed.
  it('charges a refusal only with ITS OWN reader’s writes, not an earlier reader’s', async () => {
    const store = new InMemoryKbStore()
    const gitlab = (changes: SourceChange[]): SourceReader => ({
      sources: () => ['gitlab'],
      pull: () =>
        Promise.resolve({ mode: 'full' as const, changes: iterate(changes), commit: () => {} }),
    })
    const g = (markdown: string) => sourceDoc({ id: 'gitlab:g', source: 'gitlab', markdown })
    await new KbIngestor(
      store,
      [gitlab([g('# T\n\nversion one'), sourceDoc({ id: 'gitlab:d', source: 'gitlab' })])],
      undefined,
      () => at,
    ).ingestAll()
    await seedTwo(store)
    const log = captureErrors()

    // One run, two readers: a healthy 'gitlab' pull that really updates one document and really
    // derives one tombstone, then an 'confluence' pull that is refused.
    const report = await new KbIngestor(
      store,
      [gitlab([g('# T\n\nversion two')]), readerOf([])],
      undefined,
      () => at2,
    ).ingestAll()
    log.restore()

    expect(report).toMatchObject({ updated: 1, tombstoned: 1 })
    expect(report.refusals).toEqual([
      {
        sources: ['confluence'],
        liveDocuments: 2,
        rolledBack: 0,
        explicitlyTombstoned: 0,
        outOfScopeUpdates: 0,
      },
    ])
    // …and the sentence stays true: the corpus is exactly as it was before THIS reader's pull, which
    // is the only thing the refusal ever claimed.
    expect(log.errors[0]).toContain('The corpus is exactly as it was before the pull.')
  })

  // The unqualified sentence must still be there for the ordinary case — narrowing a claim is only
  // honest if the narrow case keeps making it.
  it('still states plainly that nothing changed when nothing did', async () => {
    const store = new InMemoryKbStore()
    await seedTwo(store)
    const log = captureErrors()
    await new KbIngestor(store, readerOf([]), undefined, () => at2).ingestAll()
    log.restore()
    expect(log.errors[0]).toContain('The corpus is exactly as it was before the pull.')
    expect(log.errors[0]).not.toContain('WARNING')
  })

  // `indexVersion` is KbSearchService's result-cache key. A refused cycle costs 2 versions per
  // document (the write, then the undo) and a permanently-refusing source therefore keeps the search
  // cache cold — accepted, and deliberately NOT fixed by putting the version back, which would reuse a
  // key for different content and serve stale hits. This pins the direction: forward, always.
  it('never moves indexVersion backwards across refused cycles', async () => {
    const store = new InMemoryKbStore()
    await seedTwo(store)
    const log = captureErrors()
    const ingestor = new KbIngestor(
      store,
      readerOf([sourceDoc({ id: 'confluence:x' })]),
      undefined,
      () => at2,
    )
    const versions = [await store.indexVersion()]
    for (let cycle = 0; cycle < 3; cycle++) {
      versions.push((await ingestor.ingestAll()).indexVersion)
    }
    log.restore()
    for (let i = 1; i < versions.length; i++) {
      expect(versions[i]).toBeGreaterThan(versions[i - 1])
    }
    expect(await store.liveDocumentCount()).toBe(2) // …on a corpus that never changed
  })

  // The streaming ingest loop yields between every document so a refresh never starves live search.
  // The rollback is the same kind of loop — one store write per row, and a mis-set branch can list
  // thousands — running on the path taken exactly when something is already wrong.
  it('yields to the event loop between rollback writes, as the ingest loop does', async () => {
    const inner = new InMemoryKbStore()
    await seedTwo(inner)
    // A self-rescheduling macrotask: `turns` advances only when the event loop actually gets a turn,
    // so it measures interleaving rather than counting setImmediate calls.
    let turns = 0
    let ticking = true
    const tick = () => {
      if (ticking) {
        turns++
        setImmediate(tick)
      }
    }
    setImmediate(tick)
    const observed: number[] = []
    const store: KbStore = {
      upsert: (d) => inner.upsert(d),
      tombstone: (id, ts) => {
        observed.push(turns)
        return inner.tombstone(id, ts)
      },
      get: (id) => inner.get(id),
      liveDocuments: () => inner.liveDocuments(),
      liveDocumentCount: () => inner.liveDocumentCount(),
      hasLiveDocumentWithIdPrefix: (prefix, filter) =>
        inner.hasLiveDocumentWithIdPrefix(prefix, filter),
      indexVersion: () => inner.indexVersion(),
      asOf: () => inner.asOf(),
      searchCandidates: (q, f, l) => inner.searchCandidates(q, f, l),
    }
    const log = captureErrors()
    const report = await new KbIngestor(
      store,
      readerOf([
        sourceDoc({ id: 'confluence:x' }),
        sourceDoc({ id: 'confluence:y' }),
        sourceDoc({ id: 'confluence:z' }),
      ]),
      undefined,
      () => at2,
    ).ingestAll()
    log.restore()
    ticking = false

    expect(report.refusals[0].rolledBack).toBe(3)
    expect(observed).toHaveLength(3) // the rollback is the only thing that tombstones here
    // Strictly increasing: without the yield all three writes land in one event-loop turn and these
    // are three equal numbers. Compared against each other rather than against any literal, so the
    // assertion cannot agree with the mutant that removes the yield.
    expect(observed[1]).toBeGreaterThan(observed[0])
    expect(observed[2]).toBeGreaterThan(observed[1])
  })
})

// The formatter both operator lines go through (KbIngestor's thrown message and kb.module.ts's
// RefreshQueue summary). The behavioural tests above cover three of its four states through real
// ingests; this pins all four in one place — including the state no single listing above produces (an
// explicit delete AND an out-of-scope update in the same refused pull) — the state in which a clause
// that reported only its FIRST fact would look correct everywhere else.
describe('refusalResidueClause', () => {
  it('claims nothing changed only when nothing did', () => {
    expect(refusalResidueClause({ explicitlyTombstoned: 0, outOfScopeUpdates: 0 })).toBe(
      'The corpus is exactly as it was before the pull.',
    )
  })

  it.each([
    [{ explicitlyTombstoned: 2, outOfScopeUpdates: 0 }, ['2 document(s) that this same listing']],
    [
      { explicitlyTombstoned: 0, outOfScopeUpdates: 3 },
      ['3 document(s) whose source lies OUTSIDE'],
    ],
    [
      { explicitlyTombstoned: 2, outOfScopeUpdates: 3 },
      ['2 document(s) that this same listing', '3 document(s) whose source lies OUTSIDE'],
    ],
  ])('names every fact it has and drops the plain sentence (%p)', (residue, expected) => {
    const clause = refusalResidueClause(residue)
    for (const fact of expected) {
      expect(clause).toContain(fact)
    }
    expect(clause).toMatch(/^WARNING: /)
    expect(clause).not.toContain('The corpus is exactly as it was before the pull.')
    // …and it still ends by scoping the warning, so "WARNING" is never the last thing an operator reads.
    expect(clause).toContain('Everything else is exactly as it was before the pull.')
  })
})

// §4.3 of the branch handoff: ingest-time embedder poisoning had NO signal and did NOT self-heal.
// `TeiEmbedder` degrades to a 1024-long zero vector on any failure and never throws (deliberately —
// query-side that is a lexical-only fallback). On the INGEST side the same behaviour writes a document
// whose vectors are dead: it retrieves only lexically, `degraded` is a query-time concept so search
// reports the result as fully trustworthy, and `contentHash` welds it in place — the content has not
// changed, so every later refresh reports `skipped` and never re-embeds it.
//
// Worse than that, and the reason refusing beats flagging: for a document that ALREADY had good
// vectors, an outage-time write REPLACES them with zeros. Not writing keeps the last good version.
describe('KbIngestor — a degraded embedder must not reach the store', () => {
  // Stands in for TEI during an outage: the same zero vector, the same never-throwing, and the same
  // optional `lastEmbedDegraded` seam. `down` is flipped to model recovery.
  const outageEmbedder = (): Embedder & { down: boolean } => {
    const e = {
      down: true,
      dimension: 8,
      async embed(text: string, _kind: EmbedKind): Promise<number[]> {
        return e.down ? new Array(8).fill(0) : [1, 0, 0, 0, 0, 0, 0, text.length % 7]
      },
      lastEmbedDegraded: () => e.down,
    }
    return e
  }

  it('writes nothing, and says so, when every chunk came back a zero vector', async () => {
    const store = new InMemoryKbStore()
    const embedder = outageEmbedder()
    const ingestor = new KbIngestor(store, readerOf([sourceDoc()]), embedder, () => at)

    const report = await ingestor.ingestAll()

    expect(report.embedDeferred).toBe(1)
    // NOT counted as created/updated (nothing was written) and NOT as skipped (a skip means
    // "unchanged", which would tell an operator the corpus is current when it is not).
    expect(report).toMatchObject({ created: 0, updated: 0, skipped: 0, tombstoned: 0 })
    expect(await store.liveDocuments()).toHaveLength(0)
  })

  it('keeps the previous good vectors instead of overwriting them with zeros', async () => {
    const store = new InMemoryKbStore()
    const embedder = outageEmbedder()
    embedder.down = false
    const healthy = new KbIngestor(store, readerOf([sourceDoc()]), embedder, () => at)
    expect(await healthy.ingestAll()).toMatchObject({ created: 1 })
    const good = (await store.liveDocuments())[0]
    expect(good.chunks[0].embedding.some((x) => x !== 0)).toBe(true)

    // The document's content changes AND the embedder goes down in the same refresh.
    embedder.down = true
    const changed = sourceDoc({ markdown: '# Title\n\nbody one CHANGED\n\n## Section\n\nbody two' })
    const outage = new KbIngestor(store, readerOf([changed]), embedder, () => at)
    const report = await outage.ingestAll()

    expect(report.embedDeferred).toBe(1)
    expect(report).toMatchObject({ created: 0, updated: 0 })
    const after = (await store.liveDocuments())[0]
    expect(after.chunks[0].embedding).toEqual(good.chunks[0].embedding)
    expect(after.contentHash).toBe(good.contentHash)
  })

  it('self-heals on the next refresh once the embedder is back', async () => {
    const store = new InMemoryKbStore()
    const embedder = outageEmbedder()
    const reader = readerOf([sourceDoc()])

    const during = await new KbIngestor(store, reader, embedder, () => at).ingestAll()
    expect(during.embedDeferred).toBe(1)

    embedder.down = false
    const after = await new KbIngestor(store, reader, embedder, () => at).ingestAll()
    // `created`, not `skipped`: nothing was written the first time, so the skip-unchanged key has
    // nothing to match against. Self-healing is a consequence of not writing, not a separate mechanism.
    expect(after).toMatchObject({ created: 1, embedDeferred: 0 })
    expect((await store.liveDocuments())[0].chunks[0].embedding.some((x) => x !== 0)).toBe(true)
  })

  it('refuses on the vectors themselves, not on the optional degraded flag', async () => {
    // `lastEmbedDegraded` is optional on the port AND set-on-return, so on a multi-chunk document it
    // reflects whichever concurrent embed finished last — a race the ledger already records. The
    // decision therefore reads the produced vectors, which is a property of the data rather than of a
    // flag someone had to remember to set. This embedder implements no flag at all.
    const store = new InMemoryKbStore()
    const flagless: Embedder = { dimension: 8, embed: async () => new Array(8).fill(0) }
    const report = await new KbIngestor(
      store,
      readerOf([sourceDoc()]),
      flagless,
      () => at,
    ).ingestAll()

    expect(report.embedDeferred).toBe(1)
    expect(await store.liveDocuments()).toHaveLength(0)
  })

  it('refuses when only SOME chunks are dead, because a partly dead document is dead', async () => {
    const store = new InMemoryKbStore()
    let call = 0
    const flaky: Embedder = {
      dimension: 8,
      embed: async () => (++call === 1 ? [1, 1, 1, 1, 1, 1, 1, 1] : new Array(8).fill(0)),
    }
    const report = await new KbIngestor(store, readerOf([sourceDoc()]), flaky, () => at).ingestAll()

    expect(report.embedDeferred).toBe(1)
    expect(await store.liveDocuments()).toHaveLength(0)
  })

  it('does not confuse a full pull into tombstoning the document it deferred', async () => {
    // The deferred document is still in the listing, so the full-pull sweep must not read its absence
    // from the write path as "deleted at the source".
    const store = new InMemoryKbStore()
    const embedder = outageEmbedder()
    embedder.down = false
    await new KbIngestor(store, readerOf([sourceDoc()]), embedder, () => at).ingestAll()

    embedder.down = true
    const changed = sourceDoc({ markdown: '# Title\n\nchanged body' })
    const report = await new KbIngestor(
      store,
      readerOf([changed], 'full'),
      embedder,
      () => at,
    ).ingestAll()

    expect(report).toMatchObject({ tombstoned: 0, embedDeferred: 1 })
    expect(await store.liveDocuments()).toHaveLength(1)
  })

  // The self-healing above is only real if the next refresh LISTS the source again, and every real
  // reader short-circuits a listing whose fingerprint it has already committed (GitLab head SHA, wiki
  // digest, Confluence page version). Committing after a deferral therefore turns "the next refresh
  // rebuilds it" into "nobody rebuilds it until someone edits the page upstream" — measured in dev on
  // 2026-09-22, where 24 of 26 GitLab documents stayed missing across refreshes with an all-zero report.
  const fingerprintingReader = (changes: SourceChange[]): SourceReader & { pulls: number } => {
    const r = {
      pulls: 0,
      committed: false,
      sources: (): KbSource[] => ['confluence'],
      pull: async () => {
        r.pulls++
        if (r.committed) {
          return { mode: 'unchanged' as const, changes: iterate([]), commit: () => {} }
        }
        return {
          mode: 'full' as const,
          changes: iterate(changes),
          commit: () => {
            r.committed = true
          },
        }
      },
    }
    return r
  }

  it('withholds the fingerprint commit of a pull that deferred a document', async () => {
    const store = new InMemoryKbStore()
    const embedder = outageEmbedder()
    const reader = fingerprintingReader([sourceDoc()])

    expect(await new KbIngestor(store, reader, embedder, () => at).ingestAll()).toMatchObject({
      embedDeferred: 1,
    })

    // Recovery without any upstream change: the second pull must be a full listing again, not the
    // reader's `unchanged` short-circuit.
    embedder.down = false
    expect(await new KbIngestor(store, reader, embedder, () => at).ingestAll()).toMatchObject({
      created: 1,
      embedDeferred: 0,
    })
    expect(reader.pulls).toBe(2)
    expect((await store.liveDocuments())[0].chunks[0].embedding.some((x) => x !== 0)).toBe(true)
  })

  it('commits the fingerprint of a pull that deferred nothing', async () => {
    const store = new InMemoryKbStore()
    const embedder = outageEmbedder()
    embedder.down = false
    const reader = fingerprintingReader([sourceDoc()])

    expect(await new KbIngestor(store, reader, embedder, () => at).ingestAll()).toMatchObject({
      created: 1,
      embedDeferred: 0,
    })
    const second = await new KbIngestor(store, reader, embedder, () => at).ingestAll()

    expect(second).toMatchObject({ created: 0, updated: 0, skipped: 0 })
    expect(await store.liveDocuments()).toHaveLength(1)
  })
})

// ── page front matter carried into the document (WP-39.6, D8; plan task S2).
//
// The parsing itself belongs to `front-matter.ts` and is pinned there. What is pinned here is the
// ASYMMETRY this ingestor introduces, because every later check in the package rests on it:
//   - the CHUNKS are built from the body, so a page's record never becomes searchable prose, and
//   - the CONTENT HASH stays over the WHOLE page, front matter included, so adding a record is a
//     change the store cannot skip.
// The second half is the one that looks like an oversight and is not: `contentHash` is the
// skip-unchanged key (see chunking.ts), so hashing the body alone would answer `skipped` for a page
// whose owner has just added the code-path record, and no later refresh would ever bring it in
// either, because the body stays identical for ever.
//
// A page WITHOUT front matter has to come out exactly as it does today. The whole existing corpus is
// such a page, and a changed hash re-writes all of it on the next refresh.
//
// The golden values below MOVED ONCE, on 2026-09-18, and the reason is recorded here rather than in
// a commit message because the value staying put is the whole assertion. The skip key now covers the
// document's `sourceLang` as well as its markdown (`skipKey`, kb-ingestor.ts), which is what carries
// the developer's ruling 4 of 2026-09-17 onto documents the index already holds: their text does not
// change when the language is detected instead of hardcoded, so the old key matched, the store
// answered 'skipped', and 252 German pages kept the `'en'` a reader had invented for them. The
// one-time re-write that follows from the moved value IS that repair.
//
// One claim of the old note was wrong on its own terms and is dropped rather than carried: a skip
// never saved an embedding. `KbIngestor.apply` builds the document, embeddings and all, BEFORE the
// store is asked, so every refresh already re-embeds every document it pulls. What a skip saves is
// the store write and the `indexVersion` bump behind the search result cache.
describe('KbIngestor: page front matter reaches the document', () => {
  const record =
    '---\ncopy-state: mirrored\norigin: https://origin/x\ncode-paths:\n  - agentkit:src/**\n---\n\n'
  const declared = {
    copyState: 'mirrored',
    origin: 'https://origin/x',
    codePaths: [{ repo: 'agentkit', glob: 'src/**' }],
  }
  // The same body every case shares, so a difference in the assertions can only come from the block.
  const body = '# Title\n\nbody one\n\n## Section\n\nbody two'
  const bodyChunks = [
    ['Title', '# Title\n\nbody one'],
    ['Title#Section', '## Section\n\nbody two'],
  ]
  const build = (markdown: string) =>
    new KbIngestor(new InMemoryKbStore(), readerOf([]), undefined, () => at).buildDocument(
      sourceDoc({ markdown }),
    )

  it('carries every declared fact onto the document', async () => {
    expect((await build(`${record}${body}`)).facts).toEqual(declared)
  })

  it('keeps the record out of the chunks, because it is metadata and not citable prose', async () => {
    const built = await build(`${record}${body}`)
    // Anchor for anchor and byte for byte what the page without the block produces. A block that
    // survived here would answer a search for 'mirrored' with a YAML fragment, and `kb.read` would
    // render it as part of the page.
    expect(built.chunks.map((c) => [c.anchor, c.content])).toEqual(bodyChunks)
    // The lexical leg as well: `tokens` is what the tsvector is built from, so a token taken from the
    // record is a hit on the record.
    expect(built.chunks.flatMap((c) => c.tokens)).not.toContain('mirrored')
  })

  it('leaves a page without front matter exactly as it is today', async () => {
    const built = await build(body)
    expect(built.facts).toBeUndefined()
    // A GOLDEN hash, deliberately not recomputed through `contentHash(normalizeMarkdown(...))` here:
    // a recomputed expectation moves with any change to what the hash covers and would prove nothing.
    // The value staying put is the assertion. It moved once, deliberately, when the key took the
    // chunk format (`skipKey` in kb-ingestor.ts, L-0074), and again for unique anchors (L-0157).
    expect(built.contentHash).toBe('f6ee911f')
    expect(built.chunks.map((c) => [c.anchor, c.content])).toEqual(bodyChunks)
  })

  it('hashes the record as part of the page, so the two versions of one page cannot collide', async () => {
    expect((await build(body)).contentHash).toBe('f6ee911f')
    expect((await build(`${record}${body}`)).contentHash).toBe('b50eda33')
  })

  it('does NOT skip a page whose only change is its front matter', async () => {
    const store = new InMemoryKbStore()
    const ingest = (markdown: string) =>
      new KbIngestor(store, readerOf([sourceDoc({ markdown })]), undefined, () => at).ingestAll()

    expect(await ingest(body)).toMatchObject({ created: 1, updated: 0, skipped: 0 })
    expect((await store.get('confluence:a'))?.facts).toBeUndefined()

    // Same body, a record added: an owner recording the code paths of a page nobody edited otherwise.
    expect(await ingest(`${record}${body}`)).toMatchObject({ created: 0, updated: 1, skipped: 0 })
    expect((await store.get('confluence:a'))?.facts).toEqual(declared)
  })

  it('leaves facts absent for a block that declares none of the three', async () => {
    const built = await build(`---\ntitle: Something Else\n---\n\n${body}`)
    // Absent rather than `{}`, so an ordinary page carries no field at all and a consumer cannot read
    // an empty object as 'this page answered the question'.
    expect(built.facts).toBeUndefined()
    // …and an unrecognised block is metadata too: it is still not chunked.
    expect(built.chunks.map((c) => [c.anchor, c.content])).toEqual(bodyChunks)
  })

  it('leaves an unreadable record absent rather than half-set', async () => {
    const built = await build(`---\ncopy-state: forked\ncode-paths: 17\n---\n\n${body}`)
    // 'forked' is not one of the two admissible states and `17` is not a list of globs. Neither may
    // arrive as a value: a page that misspells its own state must never read as a page that declared
    // one (know-knowledge-and-context-architecture.md:144-147). Whether the record was ABSENT or
    // UNREADABLE is a distinction the checks make on the page they hold, not on the index; the
    // document carries the facts and nothing else.
    expect(built.facts).toBeUndefined()
    expect(built.chunks.map((c) => [c.anchor, c.content])).toEqual(bodyChunks)
  })

  it('reads only a declared field, and never fills in the others', async () => {
    // A page recording where it came from and nothing else (UC-KNOW-31, :882). A default copy state
    // invented here would exempt the page from the guideline checks that a mirrored page skips
    // (:170-174), which is a hole opened by a page that said nothing at all.
    expect((await build(`---\norigin: https://origin/x\n---\n\n${body}`)).facts).toEqual({
      origin: 'https://origin/x',
    })
  })

  it('ignores a record-shaped block in the BODY, which is prose and not a declaration', async () => {
    const prose = `intro line\n\n---\ncopy-state: mirrored\n---\n\n${body}`
    const built = await build(prose)
    // The block is front matter only when the page OPENS with it. Anything else and an author could
    // claim `mirrored` mid-page and take the page out of the reach of the guideline checks, in a place
    // no reviewer reads as a declaration.
    expect(built.facts).toBeUndefined()
    // …and nothing was cut out of the page either: prose stays prose.
    expect(built.chunks.map((c) => c.content).join('\n')).toContain('copy-state: mirrored')
  })

  it('survives an empty page', async () => {
    const built = await build('')
    expect(built.facts).toBeUndefined()
    expect(built.chunks).toEqual([])
  })

  it('indexes nothing for a page that is only a record, and still carries the facts', async () => {
    const built = await build('---\ncopy-state: migrated\n---\n')
    expect(built.facts).toEqual({ copyState: 'migrated' })
    expect(built.chunks).toEqual([])
  })
})

// ── the language is part of the skip key (developer ruling 4 of 2026-09-17, finding 39 / review 6).
//
// The measured defect this pins: detection was wired into the GitLab reader, and not one of the 273
// documents the index already held changed. Detecting a language does not touch a page's text, the
// stored hash therefore still matched, the store answered 'skipped', and 252 German pages kept the
// `'en'` that the hardcode had claimed about them. The correction had shipped and reached nothing.
describe('KbIngestor: a document whose language changed is not an unchanged document', () => {
  const markdown = '# Rancher-Katalog\n\nWie das Repo aufgebaut ist und wie es genutzt wird.'

  it('re-writes a stored document when only its sourceLang changed', async () => {
    const store = new InMemoryKbStore()
    const ingest = (sourceLang: 'de' | 'en') =>
      new KbIngestor(
        store,
        readerOf([sourceDoc({ markdown, sourceLang })]),
        undefined,
        () => at,
      ).ingestAll()

    expect(await ingest('en')).toMatchObject({ created: 1, updated: 0, skipped: 0 })
    expect((await store.get('confluence:a'))?.sourceLang).toBe('en')

    // The same page, byte for byte, now read by a reader that profiles it instead of asserting a
    // language. Before the language entered the key this was `skipped: 1` and the row kept its 'en'.
    expect(await ingest('de')).toMatchObject({ created: 0, updated: 1, skipped: 0 })
    expect((await store.get('confluence:a'))?.sourceLang).toBe('de')
  })

  it('still skips a document that really is unchanged, language included', async () => {
    // Anti-vacuity for the case above, and the property the skip exists for: `indexVersion` is the
    // search result cache key, so a refresh that re-wrote every document every time would keep the
    // cache permanently cold.
    const store = new InMemoryKbStore()
    const ingest = () =>
      new KbIngestor(
        store,
        readerOf([sourceDoc({ markdown, sourceLang: 'de' })]),
        undefined,
        () => at,
      ).ingestAll()

    expect(await ingest()).toMatchObject({ created: 1, skipped: 0 })
    const version = (await ingest()).indexVersion
    expect(await ingest()).toMatchObject({
      created: 0,
      updated: 0,
      skipped: 1,
      indexVersion: version,
    })
  })

  it('keeps two languages of one page apart in the key itself', async () => {
    // The hash, not the store: a key that ignored the language would make these two equal, and the
    // skip above would follow from that equality wherever it is compared.
    const build = (sourceLang: 'de' | 'en' | 'zh') =>
      new KbIngestor(new InMemoryKbStore(), readerOf([]), undefined, () => at).buildDocument(
        sourceDoc({ markdown, sourceLang }),
      )
    const [de, en, zh] = await Promise.all([build('de'), build('en'), build('zh')])
    expect(new Set([de.contentHash, en.contentHash, zh.contentHash]).size).toBe(3)
  })
})

// Measured on the local deployment on 2026-10-08: every pull of the `gitlab` source failed with
// `invalid byte sequence for encoding "UTF8": 0x00`, so the source was not updated at all. Three
// markdown files on ai-workbench `develop` carry a literal NUL byte, Postgres `text` refuses U+0000,
// the upsert throws, and the per-reader catch drops the whole pull. One bad byte in one document
// must cost that byte, not the source.
describe('KbIngestor: a NUL byte in one document', () => {
  // A failing assertion must not leave its Logger spy behind for the next case to count calls on.
  afterEach(() => jest.restoreAllMocks())

  // The refusal exactly as node-postgres surfaces it from the server (SQLSTATE 22021), raised for
  // any U+0000 anywhere in what would be written, which is what Postgres does for a `text` column.
  class PgLikeStore extends InMemoryKbStore {
    override upsert(doc: Parameters<InMemoryKbStore['upsert']>[0]) {
      if (JSON.stringify(doc).includes('\\u0000')) {
        const err = new Error('invalid byte sequence for encoding "UTF8": 0x00') as Error & {
          code: string
        }
        err.code = '22021'
        return Promise.reject(err)
      }
      return super.upsert(doc)
    }
  }

  const gitlabReader = (changes: SourceChange[]): SourceReader => ({
    sources: () => ['gitlab'],
    pull: () => Promise.resolve({ mode: 'full', changes: iterate(changes), commit: () => {} }),
  })
  const gitlabDoc = (id: string, markdown: string): SourceDocument =>
    sourceDoc({
      id: `gitlab:workbench-demo/ai-workbench/${id}`,
      source: 'gitlab',
      url: `https://git.example/workbench-demo/ai-workbench/-/blob/develop/${id}.md`,
      markdown,
    })

  it('reproduces the refusal: the store rejects a document that still carries a NUL', async () => {
    const built = await new KbIngestor(new InMemoryKbStore(), readerOf([])).buildDocument(
      gitlabDoc('raw', '# Raw\n\nbefore\u0000after'),
    )
    await expect(new PgLikeStore().upsert(built)).rejects.toThrow('0x00')
  })

  it('still writes every document of the pull, the NUL one with U+FFFD for each NUL', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const store = new PgLikeStore()
    const ingestor = new KbIngestor(
      store,
      gitlabReader([
        gitlabDoc('docs/a', '# A\n\nfine'),
        gitlabDoc('docs/plans/broken', '# Broken\u0000 plan\n\nsplit on\u0000\u0000 here'),
        gitlabDoc('docs/c', '# C\n\nfine too'),
      ]),
      undefined,
      () => at,
    )

    const report = await ingestor.ingestAll()

    expect(report.created).toBe(3)
    const broken = await store.get('gitlab:workbench-demo/ai-workbench/docs/plans/broken')
    expect(broken).toBeDefined()
    expect(JSON.stringify(broken)).not.toContain('\\u0000')
    expect(broken?.chunks.map((c) => c.content).join(' ')).toContain('split on\uFFFD\uFFFD here')
    // No source-level failure: the pull was not dropped.
    const messages = warn.mock.calls.map((c) => String(c[0]))
    expect(messages.filter((m) => m.includes('skipped this pull'))).toEqual([])
    // Exactly one line, naming the document, where it lives, and how many bytes were replaced.
    const nul = messages.filter((m) => m.includes('NUL'))
    expect(nul).toHaveLength(1)
    expect(nul[0]).toContain('gitlab:workbench-demo/ai-workbench/docs/plans/broken')
    expect(nul[0]).toContain(
      'https://git.example/workbench-demo/ai-workbench/-/blob/develop/docs/plans/broken.md',
    )
    expect(nul[0]).toMatch(/\b3\b/)
    warn.mockRestore()
  })

  it('leaves a clean document untouched and says nothing', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const store = new PgLikeStore()
    const reader = gitlabReader([gitlabDoc('docs/a', '# A\n\nfine')])
    await new KbIngestor(store, reader, undefined, () => at).ingestAll()
    expect(warn).not.toHaveBeenCalled()
    const doc = await store.get('gitlab:workbench-demo/ai-workbench/docs/a')
    expect(doc?.chunks[0].content).toContain('fine')
    warn.mockRestore()
  })

  it('sanitizes deterministically, so an unchanged NUL document skips on the next pull', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const ingestor = new KbIngestor(
      new PgLikeStore(),
      gitlabReader([gitlabDoc('docs/plans/broken', '# Broken\n\nx\u0000y')]),
      undefined,
      () => at,
    )
    expect((await ingestor.ingestAll()).created).toBe(1)
    expect(await ingestor.ingestAll()).toMatchObject({ created: 0, updated: 0, skipped: 1 })
    warn.mockRestore()
  })
})

// A full listing that could not cover its whole source (a GitLab reader that could not read one of
// its projects this pull) says nothing about the documents of the part it could not read, so their
// absence from it is no evidence that they were deleted (review fix W15 of design
// 2026-10-08-kb-pk-from-gitlab).
describe('KbIngestor: a full pull that retains part of its source', () => {
  afterEach(() => jest.restoreAllMocks())

  const AIWB = 'gitlab:workbench-demo/ai-workbench/'
  const PK = 'gitlab:bitbucket/PARUT/paradise-knowledge/'
  const doc = (id: string): SourceDocument =>
    sourceDoc({ id, source: 'gitlab', url: `https://git.example/${id}`, markdown: `# ${id}` })

  // One pull per call, the last one repeated; `retained` is the id prefix the pull retains.
  function readerWith(pulls: { changes: SourceChange[]; retained?: string }[]): SourceReader {
    let n = 0
    return {
      sources: () => ['gitlab'],
      pull: () => {
        const { changes, retained } = pulls[Math.min(n++, pulls.length - 1)]
        return Promise.resolve({
          mode: 'full' as const,
          changes: iterate(changes),
          commit: () => {},
          ...(retained === undefined ? {} : { retains: (id: string) => id.startsWith(retained) }),
        })
      },
    }
  }

  it('keeps the retained documents live instead of sweeping them', async () => {
    const store = new InMemoryKbStore()
    const ingestor = new KbIngestor(
      store,
      readerWith([
        { changes: [doc(`${AIWB}a`), doc(`${PK}p`), doc(`${PK}q`)] },
        { changes: [doc(`${AIWB}a`)], retained: PK },
      ]),
      undefined,
      () => at,
    )
    await ingestor.ingestAll()

    const report = await ingestor.ingestAll()

    expect(report.tombstoned).toBe(0)
    expect((await store.liveDocuments()).map((d) => d.id).sort()).toEqual(
      [`${PK}p`, `${PK}q`, `${AIWB}a`].sort(),
    )
  })

  it('still sweeps a document of the listed part that the listing no longer has', async () => {
    const store = new InMemoryKbStore()
    const ingestor = new KbIngestor(
      store,
      readerWith([
        { changes: [doc(`${AIWB}a`), doc(`${AIWB}gone`), doc(`${PK}p`)] },
        { changes: [doc(`${AIWB}a`)], retained: PK },
      ]),
      undefined,
      () => at,
    )
    await ingestor.ingestAll()

    expect((await ingestor.ingestAll()).tombstoned).toBe(1)
    expect((await store.liveDocuments()).map((d) => d.id).sort()).toEqual(
      [`${PK}p`, `${AIWB}a`].sort(),
    )
  })

  // Without leaving the retained documents out of the guard's count, a listed part that came back
  // empty would be measured against ALL pre-existing documents, the retained ones would make the
  // two counts differ, and the guard would let the listed part be wiped.
  it('keeps the wipe guard on the listed part alone', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
    const store = new InMemoryKbStore()
    const ingestor = new KbIngestor(
      store,
      readerWith([
        { changes: [doc(`${AIWB}a`), doc(`${AIWB}b`), doc(`${PK}p`)] },
        { changes: [], retained: PK },
      ]),
      undefined,
      () => at,
    )
    await ingestor.ingestAll()

    const report = await ingestor.ingestAll()

    expect(report.tombstoned).toBe(0)
    expect(report.refusals).toHaveLength(1)
    expect(report.refusals[0].liveDocuments).toBe(2)
    expect(await store.liveDocuments()).toHaveLength(3)
  })
})
