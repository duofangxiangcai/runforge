import { Logger } from '@nestjs/common'
import { DatabaseError, Pool } from 'pg'
import { tokenize } from './embedding'
import { InMemoryKbStore } from './in-memory-kb-store'
import type { KbDocument, TrilingualTitle } from './kb-shape'
import type { KbStore } from './kb-store'
import { PgVectorKbStore } from './pgvector-kb-store'

// The store's one retrieval entry point returns candidates (hit + chunk full text); these tests are
// about ranking and visibility, so they read the hits. Written against the `KbStore` port on purpose:
// the parity test below runs the SAME helper over both implementations, which is what makes it a
// conformance check rather than two separate assertions that happen to look alike.
const hitsOf = async (
  store: KbStore,
  query: Parameters<KbStore['searchCandidates']>[0],
  filter: Parameters<KbStore['searchCandidates']>[1],
  limit: number,
) => (await store.searchCandidates(query, filter, limit)).map((c) => c.hit)

// Every fixture chunk's `tokens` is built the way KbIngestor.buildDocument builds it (the three title
// languages ahead of the body, through `tokenize`) rather than from the body alone, because `upsert`
// derives the stored `tsv` FROM this field. A fixture that filled it differently would assert the
// store against a document shape no ingest produces, and the in-memory half of the parity tests would
// be ranking a different lexical leg from the pgvector half.
const chunkTokens = (title: TrilingualTitle, content: string): string[] =>
  tokenize(`${title.de} ${title.en} ${title.zh} ${content}`)

const cfg = {
  host: process.env.KB_PG_HOST ?? '203.0.113.10',
  port: Number(process.env.KB_PG_PORT ?? '5432'),
  database: process.env.KB_PG_DB ?? 'workbench_kb',
  user: process.env.KB_PG_USER ?? 'kb_app',
  password: process.env.KB_PG_PASSWORD ?? '',
}

async function reachable(): Promise<boolean> {
  const pool = new Pool({ ...cfg, connectionTimeoutMillis: 3000, max: 1 })
  try {
    await pool.query('select 1')
    return true
  } catch {
    return false
  } finally {
    await pool.end()
  }
}

// This suite operates entirely inside a throwaway `kb_test` schema and never touches the
// `public` schema (where production KB tables live) — safe to run against the real,
// possibly-populated `workbench_kb` database at any time.
describe('PgVectorKbStore (integration, real pgvector)', () => {
  let pool: Pool
  let ok = false
  beforeAll(async () => {
    ok = await reachable()
    if (!ok) {
      // CI sets KB_PG_REQUIRED (see .gitlab-ci.yml test:backend, which provides an ephemeral pgvector
      // service). There, a silent skip would false-green the coverage gate — every `it` early-returns
      // yet jest still reports "passed", so the store code appears covered while nothing ran. Fail loudly.
      if (process.env.KB_PG_REQUIRED) {
        throw new Error(
          'pgvector unreachable at ' +
            cfg.host +
            ':' +
            cfg.port +
            ' but KB_PG_REQUIRED is set — the pgvector service must be up for this suite in CI',
        )
      }
      console.warn('SKIP: pgvector unreachable at ' + cfg.host + ':' + cfg.port)
      return
    }
    pool = new Pool({ ...cfg, max: 2 })
    await pool.query('drop schema if exists kb_test cascade')
  }, 30_000)
  afterAll(async () => {
    if (!pool) return
    await pool.query('drop schema if exists kb_test cascade')
    await pool.end()
  }, 30_000)

  // Real network round trips against the remote pgvector instance (init() alone issues ~9
  // sequential statements, called twice) comfortably exceed jest's 5s default.
  it('init creates the vector + fts schema idempotently at dim 64', async () => {
    if (!ok) return
    const store = new PgVectorKbStore(pool, 64, 'kb_test')
    await store.init()
    await store.init() // idempotent
    const dim = await pool.query(
      "select atttypmod, format_type(atttypid, atttypmod) as declared_type from pg_attribute where attrelid='kb_chunk'::regclass and attname='embedding'",
    )
    // pgvector 0.8.5 stores the declared dimension in atttypmod directly (empirically verified
    // against the real instance); format_type is asserted too as an independent proof of dim 64.
    expect(dim.rows[0].atttypmod).toBe(64)
    expect(dim.rows[0].declared_type).toBe('vector(64)')
    // The additive `facts jsonb` column (WP-39.6, D8), against the real server: the second `init()`
    // above is what proves the `add column if not exists` is a no-op on a database that already has
    // it, i.e. that a redeploy does not fail the bootstrap.
    const facts = await pool.query(
      "select data_type from information_schema.columns where table_schema='kb_test' and table_name='kb_document' and column_name='facts'",
    )
    expect(facts.rows[0]?.data_type).toBe('jsonb')
    const idx = await pool.query("select indexname from pg_indexes where tablename='kb_chunk'")
    const names = idx.rows.map((r: { indexname: string }) => r.indexname)
    expect(names.some((n: string) => n.includes('hnsw'))).toBe(true)
    expect(names.some((n: string) => n.includes('tsv'))).toBe(true)
  }, 30_000)

  it('assertEmbedderDimension throws on mismatch', () => {
    // Pure logic — no DB needed. Use a stub pool so this runs even when pgvector is unreachable
    // (the real `pool` is only assigned in beforeAll when reachable); the constructor only calls
    // pool.on(), which the stub satisfies.
    const stubPool = { on: () => undefined } as unknown as Pool
    const store = new PgVectorKbStore(stubPool, 64, 'kb_test')
    expect(() => store.assertEmbedderDimension(1024)).toThrow(/dimension/i)
    expect(() => store.assertEmbedderDimension(64)).not.toThrow()
  })

  // The dimension change HIT-4398 needs in every environment (the 64-dim mock embedder → e5-large's
  // 1024), against the real server: `create table if not exists` leaves the old `vector(64)` column
  // alone, so without `alignChunkDimension` the deployment comes up Ready and every pull fails with
  // `expected 64 dimensions, not 1024`. Its own schema because it rebuilds the corpus.
  it('widens the embedding column and drops the corpus when the configured dim changes', async () => {
    if (!ok) return
    await pool.query('drop schema if exists kb_dim cascade')
    const narrow = new PgVectorKbStore(pool, 64, 'kb_dim')
    await narrow.init()
    expect(await narrow.upsert(await mkDoc('a', 'gitlab', 'invoice export'))).toBe('created')
    const versionBefore = await narrow.indexVersion()

    const wide = new PgVectorKbStore(pool, 1024, 'kb_dim')
    await wide.init()
    const declared = await pool.query(
      "select format_type(atttypid, atttypmod) as t from pg_attribute where attrelid='kb_dim.kb_chunk'::regclass and attname='embedding'",
    )
    expect(declared.rows[0].t).toBe('vector(1024)')
    expect(await wide.liveDocumentCount()).toBe(0)
    // A reader caching by version must see the corpus it cached is gone.
    expect(await wide.indexVersion()).toBe(versionBefore + 1)
    // The HNSW index has to be dropped for the `alter` and is back afterwards, or the re-ingested
    // corpus would be served by sequential scans alone.
    const idx = await pool.query("select indexname from pg_indexes where schemaname='kb_dim'")
    expect(idx.rows.map((r: { indexname: string }) => r.indexname)).toContain('kb_chunk_hnsw')
    // A second boot at the same dim leaves the corpus alone — this is not a wipe on every restart.
    await new PgVectorKbStore(pool, 1024, 'kb_dim').init()
    expect(await wide.indexVersion()).toBe(versionBefore + 1)
    await pool.query('drop schema if exists kb_dim cascade')
  }, 60_000)

  async function mkDoc(id: string, source: string, text: string, hash = text) {
    const embed = new (await import('./embedding')).MockEmbedder()
    const title = { de: '', en: id, zh: '' }
    return {
      id,
      source,
      url: `http://x/${id}`,
      title,
      sourceLang: 'en' as const,
      contentHash: hash,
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
          tokens: chunkTokens(title, text),
          embedding: await embed.embed(text, 'passage'),
        },
      ],
    }
  }

  it('upsert is transactional, skip-unchanged, versioned; tombstone hides', async () => {
    if (!ok) return
    const store = new PgVectorKbStore(pool, 64, 'kb_test')
    await store.init()
    await pool.query('delete from kb_test.kb_document') // clean slate (cascades to chunks)
    await pool.query('update kb_test.kb_meta set version = 0 where id = 1')

    expect(await store.upsert(await mkDoc('a', 'gitlab', 'invoice export'))).toBe('created')
    expect(await store.indexVersion()).toBe(1)
    expect(await store.upsert(await mkDoc('a', 'gitlab', 'invoice export'))).toBe('skipped') // same hash
    expect(await store.indexVersion()).toBe(1) // no bump
    expect(await store.upsert(await mkDoc('a', 'gitlab', 'invoice export v2', 'h2'))).toBe(
      'updated',
    )
    expect(await store.indexVersion()).toBe(2)

    const got = await store.get('a')
    expect(got?.chunks[0].content).toBe('invoice export v2')
    expect(await store.asOf()).toBe('2026-01-02T00:00:00.000Z')
    expect((await store.liveDocuments()).map((d) => d.id)).toEqual(['a'])
    expect(await store.liveDocumentCount()).toBe(1)

    expect(await store.tombstone('a', '2026-01-03T00:00:00.000Z')).toBe('tombstoned')
    expect(await store.liveDocuments()).toEqual([])
    // The read-path form of the same fact (design §6.1): a wiped corpus counts 0 while the version
    // keeps climbing, which is exactly why `index-empty` cannot rest on `indexVersion === 0` alone.
    expect(await store.liveDocumentCount()).toBe(0)
    expect(await store.indexVersion()).toBe(3)

    // The resurrection contract, against the real server. This test used to END at the tombstone, so
    // the branch `KbIngestor.rollBack` depends on — an upsert of a tombstoned row is a 'created' even
    // with an UNCHANGED content hash — had never once executed against pgvector. 'h2' below is
    // deliberately the same hash as the live version that was tombstoned: with a changed hash the
    // skip-unchanged check is never reached and the case proves nothing.
    expect(await store.upsert(await mkDoc('a', 'gitlab', 'invoice export v2', 'h2'))).toBe(
      'created',
    )
    expect(await store.liveDocumentCount()).toBe(1)
    expect((await store.get('a'))?.chunks).toHaveLength(1) // chunks are back, not just the row
    expect(await store.indexVersion()).toBe(4) // a real write, not a skip
    // …and skip-unchanged is still armed once the row is live again.
    expect(await store.upsert(await mkDoc('a', 'gitlab', 'invoice export v2', 'h2'))).toBe(
      'skipped',
    )
    expect(await store.indexVersion()).toBe(4)
  }, 30_000)

  // The same existence question InMemoryKbStore answers, as one LIMIT 1 statement: live only, the
  // prefix taken literally (a `_` or `%` in a wiki name is not a wildcard), an id equal to the
  // prefix is not a page, and the visibility filter applies.
  it('hasLiveDocumentWithIdPrefix answers from one bounded statement', async () => {
    if (!ok) return
    const store = new PgVectorKbStore(pool, 64, 'kb_test')
    await store.init()
    await pool.query('delete from kb_test.kb_document')
    const open = { governedSources: [], visibleDocIds: [] }

    await store.upsert(await mkDoc('wiki:a/b/page.md', 'gitlab', 'body'))
    await store.upsert(await mkDoc('wiki:gone/page.md', 'gitlab', 'body'))
    await store.tombstone('wiki:gone/page.md', '2026-01-03T00:00:00.000Z')
    await store.upsert(await mkDoc('wiki:bare/', 'gitlab', 'body'))
    await store.upsert(await mkDoc('wiki:x1y/page.md', 'gitlab', 'body'))

    expect(await store.hasLiveDocumentWithIdPrefix('wiki:a/b/', open)).toBe(true)
    expect(await store.hasLiveDocumentWithIdPrefix('wiki:a/bc/', open)).toBe(false)
    expect(await store.hasLiveDocumentWithIdPrefix('wiki:gone/', open)).toBe(false)
    expect(await store.hasLiveDocumentWithIdPrefix('wiki:bare/', open)).toBe(false)
    expect(await store.hasLiveDocumentWithIdPrefix('wiki:x_y/', open)).toBe(false)
    expect(await store.hasLiveDocumentWithIdPrefix('wiki:x%/', open)).toBe(false)

    const hidden = { governedSources: ['gitlab'], visibleDocIds: [] }
    const granted = { governedSources: ['gitlab'], visibleDocIds: ['wiki:a/b/page.md'] }
    expect(await store.hasLiveDocumentWithIdPrefix('wiki:a/', hidden)).toBe(false)
    expect(await store.hasLiveDocumentWithIdPrefix('wiki:a/', granted)).toBe(true)
  }, 30_000)

  // Multi-chunk documents, against the real server. Every other fixture in this suite is
  // single-chunk, and a single-chunk fixture cannot distinguish `for (const c of doc.chunks)` from
  // `doc.chunks.slice(0, 1)`, nor `c.ordinal` from the literal `0` — the only ordinal a one-chunk
  // document has IS 0. The fake-wire describe below pins both without a database; this pins the same
  // two facts where `order by ordinal`, the `int` column and the GIN index are the SERVER's rather
  // than the fake's, which is the half the fake explicitly cannot cover.
  it('writes EVERY chunk with its own ordinal and reads them back in ordinal order', async () => {
    if (!ok) return
    const { MockEmbedder, tokenize } = await import('./embedding')
    const embed = new MockEmbedder()
    const store = new PgVectorKbStore(pool, 64, 'kb_test')
    await store.init()
    await pool.query('delete from kb_test.kb_document') // clean slate (cascades to chunks)
    await pool.query('update kb_test.kb_meta set version = 0 where id = 1')

    const base = await mkDoc('multi', 'gitlab', 'invoice export overview')
    const tail = 'sepa mandate reconciliation appendix'
    // Supplied OUT of ordinal order, with ordinals that are not the array index either, so array
    // position and `ordinal` cannot stand in for one another.
    const multi = {
      ...base,
      chunks: [
        {
          ...base.chunks[0],
          id: 'multi#9',
          anchor: 'Appendix',
          ordinal: 4,
          content: tail,
          tokens: tokenize(tail),
          embedding: await embed.embed(tail, 'passage'),
        },
        { ...base.chunks[0], id: 'multi#2', anchor: 'Overview', ordinal: 1 },
      ],
    }
    expect(await store.upsert(multi)).toBe('created')

    const got = await store.get('multi')
    expect(got?.chunks.map((c) => [c.id, c.ordinal, c.anchor])).toEqual([
      ['multi#2', 1, 'Overview'],
      ['multi#9', 4, 'Appendix'],
    ])

    // …and the LAST chunk is really in the index, not merely on the row: a store that wrote only the
    // first chunk leaves this term unsearchable, with no outcome label and no error anywhere.
    const hits = await hitsOf(
      store,
      {
        tokens: tokenize('reconciliation'),
        embedding: await embed.embed('reconciliation', 'query'),
        limit: 5,
      },
      { governedSources: [] as string[], visibleDocIds: [] as string[] },
      5,
    )
    expect(hits.map((h) => h.via.anchor)).toContain('Appendix')
  }, 30_000)

  it("asOf includes tombstoned rows — freshness advances on tombstone, never regresses to ''", async () => {
    if (!ok) return
    const store = new PgVectorKbStore(pool, 64, 'kb_test')
    await store.init()
    await pool.query('delete from kb_test.kb_document') // clean slate (cascades to chunks)
    await pool.query('update kb_test.kb_meta set version = 0 where id = 1')

    const doc = await mkDoc('a', 'gitlab', 'invoice export')
    await store.upsert(doc)
    expect(await store.asOf()).toBe('2026-01-02T00:00:00.000Z')

    const tombstoneIngestedAt = '2026-01-05T00:00:00.000Z' // later than the doc's ingestedAt
    expect(await store.tombstone('a', tombstoneIngestedAt)).toBe('tombstoned')
    expect(await store.asOf()).toBe(tombstoneIngestedAt)
  }, 30_000)

  it('search ranks by cosine, enforces visibility, and matches InMemoryKbStore on the same vectors', async () => {
    if (!ok) return
    const { MockEmbedder, tokenize } = await import('./embedding')
    const embed = new MockEmbedder()
    const store = new PgVectorKbStore(pool, 64, 'kb_test')
    await store.init()
    await pool.query('delete from kb_test.kb_document') // clean slate (cascades to chunks)
    await pool.query('update kb_test.kb_meta set version = 0 where id = 1')

    const mem = new InMemoryKbStore()
    for (const [id, src, text] of [
      ['a', 'confluence', 'invoice export nightly run'],
      ['b', 'confluence', 'sepa mandate billing merge'],
      ['sec', 'gitlab', 'invoice secret governed'],
    ] as const) {
      const doc = await mkDoc(id, src, text)
      await store.upsert(doc)
      await mem.upsert(doc)
    }

    const q = {
      tokens: tokenize('invoice'),
      embedding: await embed.embed('invoice', 'query'),
      limit: 5,
    }
    const openFilter = { governedSources: ['gitlab'], visibleDocIds: [] as string[] }

    const pg = await hitsOf(store, q, openFilter, 5)
    // gitlab is governed with no grant → 'sec' excluded; top semantic hit is the invoice doc 'a'.
    expect(pg.map((h) => h.via.documentId)).not.toContain('sec')
    expect(pg[0].via.documentId).toBe('a')

    // Parity: same deterministic vectors, same relevance floor (cosine similarity > 0, mirroring
    // InMemoryKbStore's vector leg in hybrid-search.ts) → the two stores agree on the full visible
    // relevant set, even though their rankings within that set may differ (ANN nearest-first vs RRF
    // fusion).
    const memHits = await hitsOf(mem, q, openFilter, 5)
    expect(new Set(pg.map((h) => h.via.documentId))).toEqual(
      new Set(memHits.map((h) => h.via.documentId)),
    )

    // Granting the governed doc surfaces it.
    const granted = await hitsOf(
      store,
      q,
      { governedSources: ['gitlab'], visibleDocIds: ['sec'] },
      5,
    )
    expect(granted.map((h) => h.via.documentId)).toContain('sec')
  }, 30_000)

  // A doc with a hand-set 64-dim embedding, so the vector leg's ranking is decoupled from the text
  // (which drives only the lexical leg). `vec` must be length 64 to match the kb_test schema's vector(64).
  async function mkDocVec(id: string, source: string, content: string, vec: number[]) {
    const title = { de: '', en: id, zh: '' }
    return {
      id,
      source,
      url: `http://x/${id}`,
      title,
      sourceLang: 'en' as const,
      contentHash: content,
      sourceLastModified: '2026-01-01',
      ingestedAt: '2026-01-02T00:00:00.000Z',
      tombstoned: false,
      chunks: [
        {
          id: `${id}#0`,
          documentId: id,
          anchor: 'A',
          ordinal: 0,
          content,
          tokens: chunkTokens(title, content),
          embedding: vec,
        },
      ],
    }
  }

  const e = (i: number) => Array.from({ length: 64 }, (_, k) => (k === i ? 1 : 0)) // unit vector on axis i

  it('lexical-only hit surfaces via RRF and carries its real (low) cosine', async () => {
    if (!ok) return
    const { tokenize } = await import('./embedding')
    const store = new PgVectorKbStore(pool, 64, 'kb_test')
    await store.init()
    await pool.query('delete from kb_test.kb_document')
    await pool.query('update kb_test.kb_meta set version = 0 where id = 1')

    // near: embedding on axis 0 (cosine 1 with the query), text has NO query term.
    // lex:  embedding on axis 1 (cosine 0 with the query → excluded from the vector leg by the >0 floor),
    //       text contains the exact code the query asks for.
    await store.upsert(await mkDocVec('near', 'gitlab', 'generic overview paragraph', e(0)))
    await store.upsert(await mkDocVec('lex', 'gitlab', 'the req-0021 widget specification', e(1)))

    const q = { tokens: tokenize('req-0021'), embedding: e(0), limit: 5 }
    const open = { governedSources: [] as string[], visibleDocIds: [] as string[] }
    const hits = await hitsOf(store, q, open, 5)

    const ids = hits.map((h) => h.via.documentId)
    expect(ids).toContain('near') // vector leg
    expect(ids).toContain('lex') // lexical leg — would be ABSENT in the old vector-only search (cosine 0)
    const lexHit = hits.find((h) => h.via.documentId === 'lex')!
    expect(lexHit.score).toBeLessThan(0.01) // score is the real cosine (~0), NOT an RRF value (~0.016)
    const nearHit = hits.find((h) => h.via.documentId === 'near')!
    expect(nearHit.score).toBeGreaterThan(0.99) // near's cosine ~1
  }, 30_000)

  it('a hit ranked by BOTH legs outranks a hit ranked by only one leg (fused order)', async () => {
    if (!ok) return
    const { tokenize } = await import('./embedding')
    const store = new PgVectorKbStore(pool, 64, 'kb_test')
    await store.init()
    await pool.query('delete from kb_test.kb_document')
    await pool.query('update kb_test.kb_meta set version = 0 where id = 1')

    // both:    embedding e(0) (cosine 1, rank 1 on the vector leg) AND the exact query term
    //          (also ranks on the lexical leg) — contributes to fusion from BOTH legs.
    // vecOnly: embedding [1,1,0,...] — cosine ~0.707 with the query (in (0,1), so it clears the
    //          relevance floor and lands on the vector leg), but no query term → lexical leg only sees it.
    // lexOnly: embedding e(1) (cosine 0 → excluded from the vector leg by the >0 floor), but has the
    //          exact query term → lexical leg only.
    const partial = e(0).map((v, i) => (i === 1 ? 1 : v)) // [1,1,0,...,0] — cosine ~0.707 with e(0)
    await store.upsert(
      await mkDocVec('both', 'gitlab', 'the kbx7742 order confirmation flow', e(0)),
    )
    await store.upsert(
      await mkDocVec('vecOnly', 'gitlab', 'generic overview paragraph two', partial),
    )
    await store.upsert(await mkDocVec('lexOnly', 'gitlab', 'kbx7742 noted in the archive', e(1)))

    const q = { tokens: tokenize('kbx7742'), embedding: e(0), limit: 5 }
    const open = { governedSources: [] as string[], visibleDocIds: [] as string[] }
    const hits = await hitsOf(store, q, open, 5)

    const ids = hits.map((h) => h.via.documentId)
    // non-vacuous: all three must be present, otherwise indexOf(-1) comparisons below could pass
    // for the wrong reason.
    expect(ids).toContain('both')
    expect(ids).toContain('vecOnly')
    expect(ids).toContain('lexOnly')
    expect(ids.indexOf('both')).toBeLessThan(ids.indexOf('vecOnly'))
    expect(ids.indexOf('both')).toBeLessThan(ids.indexOf('lexOnly'))
  }, 30_000)

  it('labels each hit with the leg or legs that produced it', async () => {
    if (!ok) return
    const { tokenize } = await import('./embedding')
    const store = new PgVectorKbStore(pool, 64, 'kb_test')
    await store.init()
    await pool.query('delete from kb_test.kb_document')
    await pool.query('update kb_test.kb_meta set version = 0 where id = 1')

    // Same three-way fixture as the fused-order test above: one document reachable from both legs, one
    // from the vector leg only, one from the lexical leg only. Fusion collapses them into a single
    // ranked list, which is why the provenance has to be carried out of the SQL rather than inferred
    // from the score afterwards.
    const partial = e(0).map((v, i) => (i === 1 ? 1 : v))
    await store.upsert(
      await mkDocVec('both', 'gitlab', 'the kbx7742 order confirmation flow', e(0)),
    )
    await store.upsert(
      await mkDocVec('vecOnly', 'gitlab', 'generic overview paragraph two', partial),
    )
    await store.upsert(await mkDocVec('lexOnly', 'gitlab', 'kbx7742 noted in the archive', e(1)))

    const q = { tokens: tokenize('kbx7742'), embedding: e(0), limit: 5 }
    const open = { governedSources: [] as string[], visibleDocIds: [] as string[] }
    const hits = await hitsOf(store, q, open, 5)

    const foundBy = new Map(hits.map((h) => [h.via.documentId, h.foundBy]))
    expect(foundBy.get('both')).toBe('both')
    expect(foundBy.get('vecOnly')).toBe('vector')
    expect(foundBy.get('lexOnly')).toBe('lexical')
  }, 30_000)

  it('visibility is pushed into BOTH legs', async () => {
    if (!ok) return
    const { tokenize } = await import('./embedding')
    const store = new PgVectorKbStore(pool, 64, 'kb_test')
    await store.init()
    await pool.query('delete from kb_test.kb_document')
    await pool.query('update kb_test.kb_meta set version = 0 where id = 1')

    // governed doc that would match on the LEXICAL leg — it must still be filtered out when ungranted.
    await store.upsert(await mkDocVec('sec', 'gitlab', 'the req-0021 secret governed note', e(1)))
    const q = { tokens: tokenize('req-0021'), embedding: e(0), limit: 5 }

    const ungranted = await hitsOf(store, q, { governedSources: ['gitlab'], visibleDocIds: [] }, 5)
    expect(ungranted.map((h) => h.via.documentId)).not.toContain('sec')

    const granted = await hitsOf(
      store,
      q,
      { governedSources: ['gitlab'], visibleDocIds: ['sec'] },
      5,
    )
    expect(granted.map((h) => h.via.documentId)).toContain('sec')
  }, 30_000)

  // The measured retrieval miss (live campaign, findings #5/#6), rebuilt as a corpus: one chunk that
  // DEFINES the term, a heading and a title line that merely name it, and filler chunks made of the
  // German articles the question itself is made of. On the old lexical leg (a single ts_rank_cd over
  // the OR-joined query) a chunk's rank was the plain number of query-token occurrences with every
  // token weighing the same, so each filler (14 occurrences of was/ist/die) outranked the definition
  // (9, four of them the term asked about) and the answer lane reported that the sources define the
  // term nowhere. Every chunk sits on axis 1 while the query points along axis 0, so cosine is 0 for
  // all of them and BOTH stores drop them from the vector leg by its `> 0` relevance floor: what is
  // measured here is the lexical leg alone.
  const DEFINITION =
    'Die webdb ist die geteilte Cluster Datenbank fuer das SampleApp. Die webdb laeuft als MySQL ' +
    'hinter dem kube cockpit Port Forward, jeder Mandant hat in der webdb eigene Tabellen, und ' +
    'fuer die webdb gibt es kein Liquibase.'
  const HEADING = '1. webdb - Fakten'
  const TITLE_LINE = 'SampleApp Testkatalog Testdaten und webdb Strategie'
  const FILLER =
    'Was ist die Reihenfolge, und was ist die Liste? Die Antwort ist die gleiche wie die Frage: ' +
    'was ist die Reihenfolge, die zaehlt.'
  const FILLERS = ['filler-1', 'filler-2', 'filler-3', 'filler-4', 'filler-5', 'filler-6']
  const WEBDB_QUESTION = 'Was ist die webDB?'

  async function webdbCorpus(): Promise<KbDocument[]> {
    return Promise.all([
      mkDocVec('definition', 'gitlab', DEFINITION, e(1)),
      mkDocVec('heading', 'gitlab', HEADING, e(1)),
      mkDocVec('title-line', 'gitlab', TITLE_LINE, e(1)),
      ...FILLERS.map((id) => mkDocVec(id, 'gitlab', FILLER, e(1))),
    ])
  }

  it('weighs a query term by how rare it is, so the chunk that DEFINES webdb outranks the German articles of the question', async () => {
    if (!ok) return
    const { tokenize } = await import('./embedding')
    const store = new PgVectorKbStore(pool, 64, 'kb_test')
    await store.init()
    await pool.query('delete from kb_test.kb_document')
    await pool.query('update kb_test.kb_meta set version = 0 where id = 1')
    for (const doc of await webdbCorpus()) {
      await store.upsert(doc)
    }

    const q = { tokens: tokenize(WEBDB_QUESTION), embedding: e(0), limit: 20 }
    const open = { governedSources: [] as string[], visibleDocIds: [] as string[] }
    const hits = await hitsOf(store, q, open, 20)
    const ids = hits.map((h) => h.via.documentId)

    // Non-vacuous: every document of the fixture is on the leg, so the index comparisons below
    // compare two ranks and never an absent -1.
    expect([...ids].sort()).toEqual(['definition', 'heading', 'title-line', ...FILLERS].sort())
    expect(hits.every((h) => h.foundBy === 'lexical')).toBe(true)

    const rank = (id: string) => hits.findIndex((h) => h.via.documentId === id)
    expect(rank('definition')).toBe(0)
    // The tester's own cheap guard (boost a heading or title that names the term) would have
    // promoted a 17-character source and left the answer just as empty, so these two matter as much
    // as the filler: naming the term is not discussing it.
    expect(rank('definition')).toBeLessThan(rank('heading'))
    expect(rank('definition')).toBeLessThan(rank('title-line'))
    for (const filler of FILLERS) {
      expect(rank('definition')).toBeLessThan(rank(filler))
    }
  }, 30_000)

  it('ranks that corpus the way InMemoryKbStore ranks it: the two legs agree about the measured case', async () => {
    if (!ok) return
    const { tokenize } = await import('./embedding')
    const store = new PgVectorKbStore(pool, 64, 'kb_test')
    await store.init()
    await pool.query('delete from kb_test.kb_document')
    await pool.query('update kb_test.kb_meta set version = 0 where id = 1')
    const mem = new InMemoryKbStore()
    for (const doc of await webdbCorpus()) {
      await store.upsert(doc)
      await mem.upsert(doc)
    }

    // Same query, same documents, two stores whose lexical legs are written in different languages:
    // BM25 over the snapshot's token counts in hybrid-search.ts, BM25 over `tsv` lexemes and
    // ts_rank_cd's term frequency here. Since `upsert` builds `tsv` from `KbChunk.tokens`, both legs
    // now read the same tokenizer over the same text, but they still cannot produce identical numbers:
    // a chunk's length is its token count WITH repeats there and its distinct-lexeme count here, and
    // `ts_rank_cd` stops counting at 255 occurrences of one lexeme. So what is asserted is the
    // judgement, not the arithmetic.
    const q = { tokens: tokenize(WEBDB_QUESTION), embedding: e(0), limit: 20 }
    const open = { governedSources: [] as string[], visibleDocIds: [] as string[] }
    const pg = (await hitsOf(store, q, open, 20)).map((h) => h.via.documentId)
    const inMemory = (await hitsOf(mem, q, open, 20)).map((h) => h.via.documentId)

    expect(pg[0]).toBe('definition')
    expect(inMemory[0]).toBe('definition')
    const above = (ids: string[], id: string) => ids.slice(0, ids.indexOf(id))
    expect(above(pg, 'heading')).toContain('definition')
    expect(above(inMemory, 'heading')).toContain('definition')
    for (const filler of FILLERS) {
      expect(above(pg, filler)).toContain('definition')
      expect(above(inMemory, filler)).toContain('definition')
    }
  }, 30_000)

  // The same parity question asked with a word the tokenizer FOLDS, which is the one the measured
  // 'Was ist die webDB?' cannot ask: not one of its tokens is in `tokenize`'s cross-lingual alias
  // table, so it could not see that the two sides of this store were tokenized differently at all.
  //
  // 'Abrechnung' folds to the canonical token `billing`. While `tsv` was built from RAW TEXT, the
  // German page was indexed under the lexeme 'abrechnung' and the question arrived as 'billing': the
  // German page could not be reached by its own word, and the English page that literally writes
  // "billing" was returned in its place. Not "no result", the WRONG result, in the domain vocabulary
  // of this corpus. Run over both stores because InMemoryKbStore folded both sides all along and so
  // always answered this correctly, which is why the defect was invisible in every local run.
  //
  // The vectors are deliberately orthogonal to the query (cosine 0, dropped by the `> 0` floor), so
  // this measures the lexical leg alone.
  // No document id below carries a word of the alias table, on purpose: `mkDocVec` puts the id in the
  // title and the title reaches the lexical leg, so an id like 'de-billing' would have supplied the
  // folded term by itself and the test would pass with the defect still in place.
  const BILLING_QUESTION = 'Wie laeuft die Abrechnung?'

  async function billingCorpus(): Promise<KbDocument[]> {
    return Promise.all([
      // Writes 'Abrechnung' and never the English word, and shares no OTHER token with the question:
      // the folded term is the only way in, so its absence from the result is unambiguous.
      mkDocVec(
        'german-page',
        'gitlab',
        'Abrechnung der Mandanten erfolgt monatlich, jede Rechnung geht an das Cluster.',
        e(1),
      ),
      // Writes "billing" and never the German word. This one always matched, before and after.
      mkDocVec(
        'english-page',
        'gitlab',
        'Tenant billing runs monthly for every invoice of a tenant.',
        e(1),
      ),
      // German, same shape, about something else: it holds the question's articles and verb but not
      // its subject, so it is what the question used to be answered WITH.
      mkDocVec(
        'german-other',
        'gitlab',
        'Die Zustellung der Exporte laeuft monatlich ueber den Kube Cockpit Port Forward.',
        e(1),
      ),
    ])
  }

  it('reaches a GERMAN page through the German word the tokenizer folds, and agrees with InMemoryKbStore about it', async () => {
    if (!ok) return
    const store = new PgVectorKbStore(pool, 64, 'kb_test')
    await store.init()
    await pool.query('delete from kb_test.kb_document')
    await pool.query('update kb_test.kb_meta set version = 0 where id = 1')
    const mem = new InMemoryKbStore()
    for (const doc of await billingCorpus()) {
      await store.upsert(doc)
      await mem.upsert(doc)
    }
    const open = { governedSources: [] as string[], visibleDocIds: [] as string[] }

    // The folded term ALONE, so nothing else can carry a document onto the leg: both pages that talk
    // about billing, in either language, and neither of them by a shared surface form. While `tsv`
    // was built from raw text this answered ['english-page'] and nothing else.
    const alias = { tokens: tokenize('Abrechnung'), embedding: e(0), limit: 10 }
    const aliasHits = (await hitsOf(store, alias, open, 10)).map((h) => h.via.documentId)
    expect([...aliasHits].sort()).toEqual(['english-page', 'german-page'])

    // The whole question as the campaign measured it. Asserted as the visible relevant SET rather than
    // as an order, which is what the two stores owe each other (see the cosine parity test above): the
    // defect was that the German page was not in the pgvector set at all while it was in the in-memory
    // one, and 'german-other' is there in both to keep the comparison non-vacuous.
    const q = { tokens: tokenize(BILLING_QUESTION), embedding: e(0), limit: 10 }
    const pg = (await hitsOf(store, q, open, 10)).map((h) => h.via.documentId)
    const inMemory = (await hitsOf(mem, q, open, 10)).map((h) => h.via.documentId)
    expect(pg).toContain('german-page')
    expect(pg).toContain('german-other')
    expect(new Set(pg)).toEqual(new Set(inMemory))
  }, 30_000)

  it('searchCandidates carries each hit together with the full chunk text (SQL content column), not the snippet', async () => {
    if (!ok) return
    const store = new PgVectorKbStore(pool, 64, 'kb_test')
    await store.init()
    await pool.query('delete from kb_test.kb_document')
    await pool.query('update kb_test.kb_meta set version = 0 where id = 1')

    const long = 'sepa mandate '.repeat(200) // far exceeds DEFAULT_SNIPPET_MAX
    await store.upsert(await mkDoc('a', 'gitlab', long))

    const { tokenize } = await import('./embedding')
    const q = { tokens: tokenize('sepa'), embedding: e(0), limit: 5 }
    const open = { governedSources: [] as string[], visibleDocIds: [] as string[] }
    const candidates = await store.searchCandidates(q, open, 5)

    expect(candidates).toHaveLength(1)
    expect(candidates[0].text).toBe(long)
    expect(candidates[0].text.length).toBeGreaterThan(candidates[0].hit.snippet.length)
  }, 30_000)
})

// ---------------------------------------------------------------------------------------------
// The resurrection contract, WITHOUT a database.
//
// `KbIngestor.rollBack` — the fix for the wipe-guard Critical — rests on one sentence of
// `PgVectorKbStore.upsert`: an upsert of a **tombstoned** row is a `'created'`, and it really rewrites
// the row, EVEN WHEN THE CONTENT HASH IS UNCHANGED. Degrade that to `'skipped'`/`'updated'` and the
// second refresh cycle sees `created = {}`, the guard's predicate stops matching, and the derived
// sweep tombstones the real corpus with no error anywhere. That is the Critical, reached through the
// store rather than through the ingestor.
//
// Nothing pinned it. The integration suite above self-skips wherever pgvector is unreachable (a skip
// that reports as a pass), and even with pgvector up it stopped at the tombstone — it never upserted
// again — so both mutations survived the whole backend suite. `kb-index.spec.ts` covers the identical
// sentence in `KbIndex`, but with a CHANGED hash, so it does not pin the load-bearing case either.
//
// These run everywhere, on a fake pg wire: upsert/tombstone are pure statement sequences over
// `content_hash`/`tombstoned`, which is exactly the logic that was unpinned.
//
// EXACTLY WHAT THIS FAKE PROVES, and what it does not. Round 4's first version dispatched on
// `startsWith` and then re-implemented the semantics from positional parameters, ignoring the SQL body
// — so it hard-coded `tombstoned: false` on every document insert and therefore could not answer the
// one question it was built to ask: seven separate SQL drifts (including `on conflict … tombstoned=false`
// → `tombstoned=kb_document.tombstoned`, i.e. the wipe-guard Critical verbatim) survived the whole
// suite. This version **derives its state from the statement it was handed**:
//   * the column list and the VALUES list of each INSERT are zipped, so `$n` really is positional —
//     swap two binds and the values land in the wrong columns, visibly;
//   * `on conflict … do update set` is applied assignment by assignment (`excluded.x`, `kb_document.x`
//     and literals), so whether a resurrection upsert clears `tombstoned` is READ, never assumed;
//   * `update … set` is parsed the same way, binds included;
//   * the `tombstoned = false` filters of `get`/`liveDocuments`/`liveDocumentCount` are applied only
//     when the statement actually carries them;
//   * every statement is matched WHOLE (anchored), so any clause this fake does not model — an extra
//     `and 1=0`, a dropped `for update` — is an unrecognised statement and throws, rather than being
//     silently skipped past by a prefix match.
// IT THEREFORE PROVES, and this list is measured rather than asserted:
//   * the outcome logic over `content_hash`/`tombstoned` — created / skipped / updated / tombstoned /
//     created(resurrection) / skipped — and the ABSOLUTE index version after each of those;
//   * the column-to-bind mapping IN FULL on both write statements: all ten `kb_document` columns on
//     the create path and all seven `kb_chunk` columns (the `tsv` bind included, which is the chunk's
//     own token list and so carries the three title languages), each fixture field distinct so a
//     swapped pair cannot alias into a passing value —
//     and, since round 7, on a MULTI-CHUNK document, so the mapping is pinned for EVERY chunk rather
//     than for the first one only. A single-chunk fixture proved neither of the two facts a
//     multi-chunk one does: that the loop writes the whole set (`doc.chunks.slice(0, 1)` survived the
//     entire suite), and that `ordinal` is bound PER CHUNK (the literal `0` survived it too, because
//     the only ordinal a one-chunk document has IS 0);
//   * all NINE `on conflict … do update set` assignments, asserted on the UPDATE path (a re-ingest of
//     a live row) AND on the RESURRECTION path — not on the create path alone, which is how
//     `source=excluded.url, url=excluded.source` once survived the entire suite;
//   * that the chunk set is REPLACED on an update, never diffed — and that `get()` returns it in
//     ORDINAL order, not insertion order: the replacement set is supplied out of ordinal order with
//     ordinals that are not the array index, so binding a constant (or the index) instead of
//     `c.ordinal` moves a value this file asserts on. What is NOT pinned by value is the SQL clause
//     `order by ordinal` itself — dropping it makes the read an unrecognised statement and throws,
//     an anchored-match refusal, and whether Postgres orders an unordered select the same way is a
//     server property (see below);
//   * that the resurrection upsert really clears `tombstoned` and re-inserts the chunks WITH their
//     vector and their (new) title in `tsv`;
//   * the statement SEQUENCE of every path, transaction boundaries included: `begin`/`commit` on the
//     write, skip and idempotent-tombstone paths, and `rollback`-without-`commit` plus a re-throw
//     when a mid-transaction statement fails;
//   * `asOf()`'s aggregate direction and that it counts tombstoned rows;
//   * that the store sends no statement other than the ones written here.
// It does NOT prove — and cannot, without a server (see OWED-ON-80.md §5.3.1):
//   * that any of this SQL is valid Postgres or means there what it means here: `::vector` casts,
//     jsonb, `text[]`, real `on conflict` arbitration, `to_tsvector` (the fake stores that bind's
//     STRING; whether Postgres actually indexes those title terms as lexemes is a server property),
//     the HNSW/GIN indexes;
//   * ATOMICITY. `begin`/`commit`/`rollback` are no-ops in this fake, so the transaction boundaries
//     above are pinned as statements SENT IN ORDER and nothing more: that the server really undoes
//     the half-written document behind the `catch → rollback` arm is untested here;
//   * anything about concurrency. `for update` is pinned as TEXT only; this fake is single-threaded and
//     models no row locks, so the race the lock exists to close is untested here;
//   * `searchCandidates`' SQL at all — it is never executed on this wire (it would throw);
//   * that pgvector rejects a zero-length vector, or enforces the declared dimension;
//   * that PostgreSQL's `order by ordinal` sorts an `int` column the way this fake's numeric compare
//     does, or that the chunk rows of a multi-chunk document survive the real `on delete cascade`.
// The integration `describe` above is where those live, and it only executes where pgvector is reachable.
//
// HOW MUCH OF THIS ACTUALLY RUNS HERE. This file reports 21 passing tests locally, and that number
// flatters itself: 11 of them belong to the integration `describe`, and 10 of those early-return the
// moment `reachable()` says no — jest still prints them as passed. Only `assertEmbedderDimension
// throws on mismatch` (pure logic, stub pool) really executes there. So the local evidence is the
// **9 tests of the fake-wire `describe` below**, plus that one. Every claim in the two lists above is
// measured against those 9; nothing in this file counts a self-skipped integration test as coverage.
// ---------------------------------------------------------------------------------------------

type FakeRow = Record<string, unknown>

// Split a SQL list on TOP-LEVEL commas only — the chunk insert's `to_tsvector('simple', $7)` carries
// one of its own.
function splitSqlList(list: string): string[] {
  const out: string[] = []
  let depth = 0
  let current = ''
  for (const ch of list) {
    if (ch === '(') depth++
    if (ch === ')') depth--
    if (ch === ',' && depth === 0) {
      out.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  out.push(current)
  return out.map((s) => s.trim())
}

// Resolve one value expression of a VALUES/SET list against that statement's bind parameters. `$n` is
// positional (so a swapped index really does land in the wrong column), literals are themselves, and
// the two wrappers the store actually writes (`::cast`, `to_tsvector('simple', $n)`) are unwrapped.
// Anything else throws rather than being guessed at.
function fakeValue(expr: string, params: readonly unknown[]): unknown {
  const bare = expr.trim().replace(/::[a-z_]+(\[\])?$/, '')
  const tsv = /^to_tsvector\('simple', (\$\d+)\)$/.exec(bare)
  const token = tsv ? tsv[1] : bare
  const bind = /^\$(\d+)$/.exec(token)
  if (bind) {
    const i = Number(bind[1]) - 1
    if (i >= params.length) {
      throw new Error(`FakePgWire: $${bind[1]} has no bound parameter`)
    }
    return params[i]
  }
  if (token === 'false') return false
  if (token === 'true') return true
  if (token === 'null') return null
  throw new Error(`FakePgWire: unsupported value expression — ${expr}`)
}

// Zip a statement's column list against its value list. Length mismatch is an error, not a truncation:
// a dropped column would otherwise read as a `undefined` field nobody asserts on.
function rowFromInsert(cols: string, values: string, params: readonly unknown[]): FakeRow {
  const c = splitSqlList(cols)
  const v = splitSqlList(values)
  if (c.length !== v.length) {
    throw new Error(`FakePgWire: ${c.length} column(s) but ${v.length} value(s)`)
  }
  const row: FakeRow = {}
  c.forEach((name, i) => {
    row[name] = fakeValue(v[i], params)
  })
  return row
}

// Apply a `set a=…, b=…` list to `target`. `excluded.x` reads the row the INSERT proposed;
// `kb_document.x` reads the row already stored (each column is assigned at most once in this store's
// SQL, so reading it off the partially-updated copy is the same value).
function applyAssignments(
  target: FakeRow,
  assignments: string,
  excluded: FakeRow,
  params: readonly unknown[],
): void {
  for (const assignment of splitSqlList(assignments)) {
    const eq = assignment.indexOf('=')
    if (eq < 0) {
      throw new Error(`FakePgWire: unsupported assignment — ${assignment}`)
    }
    const column = assignment.slice(0, eq).trim()
    const expr = assignment.slice(eq + 1).trim()
    if (expr.startsWith('excluded.')) {
      const from = expr.slice('excluded.'.length)
      if (!(from in excluded)) {
        throw new Error(`FakePgWire: excluded.${from} is not a column of this insert`)
      }
      target[column] = excluded[from]
    } else if (expr.startsWith('kb_document.')) {
      target[column] = target[expr.slice('kb_document.'.length)]
    } else {
      target[column] = fakeValue(expr, params)
    }
  }
}

class FakePgWire {
  readonly docs = new Map<string, FakeRow>()
  readonly chunks = new Map<string, FakeRow[]>()
  version = 0
  readonly log: string[] = []
  // Fault injection for the `catch → rollback` path. The statement is logged first, then it throws,
  // so the log shows exactly how far the store got. `rollback` itself is never failed.
  failOn: RegExp | null = null

  query(sql: string, params: unknown[] = []): { rows: FakeRow[] } {
    const q = sql.replace(/\s+/g, ' ').trim().toLowerCase()
    this.log.push(q)
    if (q !== 'rollback' && this.failOn?.test(q)) {
      throw new Error(`FakePgWire: injected failure — ${q}`)
    }
    if (q === 'begin' || q === 'commit' || q === 'rollback') {
      return { rows: [] }
    }

    // The outcome read of `upsert`. `for update` is part of the statement this fake accepts: dropping
    // the row lock re-opens the concurrent-upsert race, and since the fake cannot model locking at all,
    // it pins the text and refuses the unlocked variant outright rather than passing it silently.
    const outcomeRead =
      /^select content_hash, tombstoned from kb_document where id = \$(\d+) for update$/.exec(q)
    if (outcomeRead) {
      const row = this.docs.get(String(fakeValue(`$${outcomeRead[1]}`, params)))
      return { rows: row ? [{ content_hash: row.content_hash, tombstoned: row.tombstoned }] : [] }
    }
    const tombstoneRead = /^select tombstoned from kb_document where id = \$(\d+) for update$/.exec(
      q,
    )
    if (tombstoneRead) {
      const row = this.docs.get(String(fakeValue(`$${tombstoneRead[1]}`, params)))
      return { rows: row ? [{ tombstoned: row.tombstoned }] : [] }
    }

    const docInsert =
      /^insert into kb_document \(([^)]+)\) values \(([^)]+)\) on conflict \(id\) do update set (.+)$/.exec(
        q,
      )
    if (docInsert) {
      const proposed = rowFromInsert(docInsert[1], docInsert[2], params)
      // pg parses jsonb on the way out; the store hands it a JSON string on the way in.
      proposed.title = JSON.parse(String(proposed.title)) as unknown
      // `facts` is the second jsonb column and gets the same treatment, except that a page declaring
      // no record binds a real `null` rather than a JSON string. Guarded by the key test rather than
      // written unconditionally: a store that does not bind the column at all must leave the row
      // WITHOUT it, so the row assertions can tell an unwritten column from one written as null.
      if ('facts' in proposed) {
        proposed.facts =
          proposed.facts === null ? null : (JSON.parse(String(proposed.facts)) as unknown)
      }
      const id = String(proposed.id)
      const existing = this.docs.get(id)
      if (existing) {
        const updated = { ...existing }
        applyAssignments(updated, docInsert[3], proposed, params)
        this.docs.set(id, updated)
      } else {
        this.docs.set(id, proposed)
      }
      return { rows: [] }
    }

    // The multi-row form: one statement per document, parallel arrays unnested in a fixed bind order
    // ($1 ids, $2 document id, $3 anchors, $4 ordinals, $5 contents, $6 embeddings, $7 token strings).
    if (/^insert into kb_chunk \(.+\) select .+ from unnest\(/s.test(q)) {
      const [ids, documentId, anchors, ordinals, contents, embeddings, tokens] = params as [
        string[],
        string,
        string[],
        number[],
        string[],
        string[],
        string[],
      ]
      const rows = ids.map((id, i) => ({
        id,
        document_id: documentId,
        anchor: anchors[i],
        ordinal: ordinals[i],
        content: contents[i],
        embedding: embeddings[i],
        tsv: tokens[i],
      }))
      this.chunks.set(documentId, [...(this.chunks.get(documentId) ?? []), ...rows])
      return { rows: [] }
    }

    const chunkInsert = /^insert into kb_chunk \(([^)]+)\) values \((.+)\)$/.exec(q)
    if (chunkInsert) {
      const row = rowFromInsert(chunkInsert[1], chunkInsert[2], params)
      const documentId = String(row.document_id)
      this.chunks.set(documentId, [...(this.chunks.get(documentId) ?? []), row])
      return { rows: [] }
    }

    const chunkDelete = /^delete from kb_chunk where document_id = \$(\d+)$/.exec(q)
    if (chunkDelete) {
      this.chunks.delete(String(fakeValue(`$${chunkDelete[1]}`, params)))
      return { rows: [] }
    }

    const docUpdate = /^update kb_document set (.+) where id = \$(\d+)$/.exec(q)
    if (docUpdate) {
      const row = this.docs.get(String(fakeValue(`$${docUpdate[2]}`, params)))
      if (row) {
        applyAssignments(row, docUpdate[1], {}, params)
      }
      return { rows: [] }
    }

    if (q === 'update kb_meta set version = version + 1 where id = 1') {
      this.version++
      return { rows: [] }
    }
    if (q === 'select version from kb_meta where id = 1') {
      return { rows: [{ version: String(this.version) }] }
    }
    // The aggregate is READ, not assumed: `asOf()` owes the index a MAXIMUM ("as of" must never
    // regress), so `max(…) → min(…)` has to change the answer here rather than slip past a handler
    // that matched the whole string and then computed whatever it liked. No `where` clause is
    // modelled — adding one makes this an unrecognised statement, which is the point: `asOf` counts
    // tombstoned rows too.
    const asOfRead = /^select (max|min)\(ingested_at\) as max from kb_document$/.exec(q)
    if (asOfRead) {
      const all = [...this.docs.values()].map((r) => String(r.ingested_at)).sort()
      return { rows: [{ max: (asOfRead[1] === 'max' ? all.at(-1) : all.at(0)) ?? null }] }
    }

    // `( where tombstoned = false)?` is optional in the pattern and honoured only when present, so
    // deleting the filter changes the ANSWER (deleted documents come back) instead of changing nothing.
    const liveDocs = /^select \* from kb_document( where tombstoned = false)?$/.exec(q)
    if (liveDocs) {
      return { rows: this.rows(liveDocs[1] !== undefined) }
    }
    const liveCount =
      /^select count\(\*\)::bigint as n from kb_document( where tombstoned = false)?$/.exec(q)
    if (liveCount) {
      return { rows: [{ n: String(this.rows(liveCount[1] !== undefined).length) }] }
    }
    const docRead =
      /^select \* from kb_document where id = \$(\d+)( and tombstoned = false)?$/.exec(q)
    if (docRead) {
      const row = this.docs.get(String(fakeValue(`$${docRead[1]}`, params)))
      const hidden = docRead[2] !== undefined && row?.tombstoned === true
      return { rows: row && !hidden ? [row] : [] }
    }

    const chunkRead =
      /^select (.+) from kb_chunk where document_id = \$(\d+) order by ordinal$/.exec(q)
    if (chunkRead) {
      const columns = splitSqlList(chunkRead[1])
      const rows = this.chunks.get(String(fakeValue(`$${chunkRead[2]}`, params))) ?? []
      // `order by ordinal` is HONOURED, not just matched: sort by the stored `ordinal` value (a
      // stable sort, so rows sharing an ordinal keep insertion order). Without this the clause was
      // pinned as text only, and a write that bound a constant ordinal — every chunk `0` — left the
      // read order silently equal to insertion order and the drift invisible.
      const ordered = [...rows].sort((a, b) => Number(a.ordinal) - Number(b.ordinal))
      // Project exactly the selected columns — a read that stopped selecting `content` must not keep
      // getting it for free out of the fake's own storage.
      return { rows: ordered.map((r) => Object.fromEntries(columns.map((c) => [c, r[c]]))) }
    }

    throw new Error(`FakePgWire: unrecognised statement — ${q}`)
  }

  private rows(liveOnly: boolean): FakeRow[] {
    return [...this.docs.values()].filter((r) => !liveOnly || r.tombstoned === false)
  }
}

// The constructor's `pool.on('connect', …)` (pinning `search_path`) is a connection concern with no
// bearing on the outcome logic, so the fake accepts and ignores the registration.
function fakePool(wire: FakePgWire): Pool {
  const run = (sql: string, params?: unknown[]) => Promise.resolve(wire.query(sql, params))
  return {
    on: () => undefined,
    query: run,
    connect: () => Promise.resolve({ query: run, release: () => undefined }),
  } as unknown as Pool
}

describe('PgVectorKbStore.upsert outcomes (fake pg wire — runs without a database)', () => {
  // Every field is DISTINCT from every other, so an assertion naming all of them discriminates a
  // swapped bind pair (e.g. `source_last_modified`/`ingested_at`) rather than comparing a value to
  // its own twin. `over` supplies the second version of a document on the UPDATE path.
  //
  // TWO chunks, not one. A single-chunk fixture cannot tell a store that writes `doc.chunks` from one
  // that writes `doc.chunks.slice(0, 1)`: with one chunk both do the same thing, and every real
  // document is multi-chunk. Nor can it tell `c.ordinal` from the literal `0`, because the only
  // ordinal a one-chunk document has IS 0. Both of those survived the entire suite until this fixture
  // grew a second chunk.
  const doc = (id: string, hash: string, over: Partial<KbDocument> = {}): KbDocument => {
    // Hoisted out of the literal because the chunks below are built FROM it: `upsert` binds `tsv` from
    // `chunk.tokens`, and `tokens` carries the title, so the second version of a document has to carry
    // its new title down into its chunks exactly as KbIngestor would.
    const title = over.title ?? { de: 'Ahoi', en: 'Anchor', zh: '锚' }
    return {
      id,
      source: 'confluence',
      url: `https://x/${id}`,
      title,
      sourceLang: 'en' as const,
      contentHash: hash,
      sourceLastModified: '2026-06-01T00:00:00Z',
      ingestedAt: '2026-06-08T00:00:00Z',
      tombstoned: false,
      path: ['Guides', 'Export'],
      ...over,
      chunks: over.chunks ?? [
        {
          id: `${id}#0`,
          documentId: id,
          anchor: 'Export#Nightly',
          ordinal: 0,
          content: hash,
          tokens: chunkTokens(title, hash),
          embedding: [1, 0, 0],
        },
        {
          id: `${id}#1`,
          documentId: id,
          anchor: 'Export#Weekly',
          ordinal: 1,
          content: `${hash}-tail`,
          tokens: chunkTokens(title, `${hash}-tail`),
          embedding: [0, 0, 1],
        },
      ],
    }
  }

  // The SECOND version of `confluence:a` — every column the `on conflict … do update set` clause names
  // carries a different value from the first, which is the whole reason the update-path assertions
  // below can tell a dropped assignment from a copied one.
  const v2 = (hash: string): Partial<KbDocument> => ({
    source: 'gitlab',
    url: 'https://y/confluence:a',
    title: { de: 'Bord', en: 'Berth', zh: '泊' },
    sourceLang: 'de',
    contentHash: hash,
    sourceLastModified: '2026-07-01T00:00:00Z',
    ingestedAt: '2026-07-08T00:00:00Z',
    path: ['Handbook', 'Import'],
  })

  // What the fake's `kb_document` row must look like after v1, and after v2. Spelled out column by
  // column: ten of these eleven are assigned by the on-conflict clause, and a mutation that drops or
  // swaps any one of them has to move a value visible here.
  //
  // `facts` is `null` here because this fixture declares no page record, and it is written out rather
  // than left off: the column has to be BOUND for a page without a record too, or the record of a
  // previous version of the page survives its own removal (see the clearing test below).
  const rowV1 = {
    id: 'confluence:a',
    source: 'confluence',
    url: 'https://x/confluence:a',
    title: { de: 'Ahoi', en: 'Anchor', zh: '锚' },
    source_lang: 'en',
    content_hash: 'h1',
    source_last_modified: '2026-06-01T00:00:00Z',
    ingested_at: '2026-06-08T00:00:00Z',
    tombstoned: false,
    path: ['Guides', 'Export'],
    facts: null,
  }
  const rowV2 = (hash: string) => ({
    id: 'confluence:a',
    source: 'gitlab',
    url: 'https://y/confluence:a',
    title: { de: 'Bord', en: 'Berth', zh: '泊' },
    source_lang: 'de',
    content_hash: hash,
    source_last_modified: '2026-07-01T00:00:00Z',
    ingested_at: '2026-07-08T00:00:00Z',
    tombstoned: false,
    path: ['Handbook', 'Import'],
    facts: null,
  })

  // The one sequence the rollback depends on, run against BOTH stores and compared to each other —
  // `kb-ingestor.ts` states as a fact that "`upsert` on a tombstoned row is a 'created', in both the
  // in-memory and the pgvector store", and that sentence had never been executed for the pgvector half.
  // Step 5 is the load-bearing one: the SAME hash as the last live version.
  const sequence = async (store: KbStore): Promise<string[]> => [
    await store.upsert(doc('confluence:a', 'h1')),
    await store.upsert(doc('confluence:a', 'h1')),
    await store.upsert(doc('confluence:a', 'h2')),
    await store.tombstone('confluence:a', '2026-06-09T00:00:00Z'),
    await store.upsert(doc('confluence:a', 'h2')),
    await store.upsert(doc('confluence:a', 'h2')),
  ]

  it('agrees with InMemoryKbStore outcome for outcome, resurrection included', async () => {
    const pg = await sequence(new PgVectorKbStore(fakePool(new FakePgWire()), 3, 'kb_test'))
    const mem = await sequence(new InMemoryKbStore())
    expect(pg).toEqual(mem)
    // Spelled out as well as compared, so a regression in BOTH stores cannot make this pass.
    expect(pg).toEqual(['created', 'skipped', 'updated', 'tombstoned', 'created', 'skipped'])
  })

  it('really rewrites the resurrected row — it is not a skip wearing a different label', async () => {
    const wire = new FakePgWire()
    const store = new PgVectorKbStore(fakePool(wire), 3, 'kb_test')
    await store.upsert(doc('confluence:a', 'h1'))
    // CREATE path: every one of the ten columns the INSERT names gets the bind the column list says
    // it gets. Not cosmetic — the wipe guard's own scope filter is `d.source` and `searchCandidates`'
    // governance filter is `d.source <> all($2)`, so a swapped pair takes every in-scope document out
    // of scope: the guard silently stops guarding AND governed documents become visible ungranted.
    // `toEqual`, not `toMatchObject`, so an added or renamed column fails too.
    expect(wire.docs.get('confluence:a')).toEqual(rowV1)
    // The chunk INSERT's seven binds, in full, for EVERY chunk of a two-chunk document — not just the
    // first. `tsv` is bound from the chunk's OWN `tokens` and not from its raw text, which is what
    // makes the write side and the read side one tokenizer: the old bind was the document title plus
    // `c.content` verbatim, so Postgres tokenized the index while `tokenize()` tokenized the query,
    // and a German question folded to an English lexeme reached the wrong pages. Asserted as the
    // lowercased, alias-folded, space-joined token list, which is what `tokenize` produced for
    // title + body: bind `c.content` again and this value changes visibly. The three title languages
    // are still in it, now because `tokens` carries them (kb-ingestor.ts's intent, "a title-only term
    // still retrieves the document"), so losing them still shows here. The second row is what makes
    // `for (const c of doc.chunks)` load-bearing: write
    // only the first and the document stays live and browsable while everything past its first
    // heading is permanently unsearchable and unreadable — the same class of silent hole, with no
    // outcome label, no error and no version difference to show it.
    expect(wire.chunks.get('confluence:a')).toEqual([
      {
        id: 'confluence:a#0',
        document_id: 'confluence:a',
        anchor: 'Export#Nightly',
        ordinal: 0,
        content: 'h1',
        embedding: '[1,0,0]',
        tsv: 'ahoi anchor 锚 h1',
      },
      {
        id: 'confluence:a#1',
        document_id: 'confluence:a',
        anchor: 'Export#Weekly',
        ordinal: 1,
        content: 'h1-tail',
        embedding: '[0,0,1]',
        // Two lexemes for 'h1-tail', not one: `tokenize` splits on every non-letter/digit boundary
        // while Postgres' own parser would have indexed 'h1-tail' as a compound as well, a form no
        // query token can ever be.
        tsv: 'ahoi anchor 锚 h1 tail',
      },
    ])
    // ABSOLUTE, not "greater than a baseline read from this same store": a mutation that stops
    // bumping the version lowers a relative comparison's two sides equally and survives.
    expect(await store.indexVersion()).toBe(1)

    await store.tombstone('confluence:a', '2026-06-09T00:00:00Z')
    expect(await store.liveDocumentCount()).toBe(0)
    expect(wire.chunks.get('confluence:a')).toBeUndefined() // tombstone cleared them
    // The tombstone UPDATE's own binds: the flag and the freshness stamp both land on the row the
    // caller named. (`ingested_at` is what `asOf()` reports, and `tombstoned` is the whole point.)
    expect(wire.docs.get('confluence:a')).toEqual({
      ...rowV1,
      tombstoned: true,
      ingested_at: '2026-06-09T00:00:00Z',
    })
    expect(await store.get('confluence:a')).toBeUndefined() // …and the read path hides it
    // A tombstone MUST bump the index version: `indexVersion()` is KbSearchService's result-cache
    // key, so a tombstone that does not bump it leaves the deleted document being served out of
    // cache until some unrelated upsert bumps it for free.
    expect(await store.indexVersion()).toBe(2)

    // The resurrection carries a NEW value for every column except `content_hash` — deliberately the
    // same hash as the live version that was tombstoned, because with a changed hash the
    // skip-unchanged check is never reached and the case proves nothing.
    expect(await store.upsert(doc('confluence:a', 'h1', v2('h1')))).toBe('created')

    // Live, searchable and versioned again: the three things a 'skipped' would NOT have done.
    expect(await store.liveDocumentCount()).toBe(1)
    // UPDATE path, on the resurrection. Read off the stored row column by column, so the whole
    // `on conflict … do update set` clause is pinned where it is written: degrade `tombstoned=false`
    // to `tombstoned=kb_document.tombstoned` and the upsert still answers 'created' while the row
    // stays deleted forever (the wipe-guard Critical, reached through the store), and drop or swap
    // any of the other eight and a stale value survives here.
    expect(wire.docs.get('confluence:a')).toEqual(rowV2('h1'))
    expect((await store.get('confluence:a'))?.chunks).toHaveLength(2) // BOTH chunks, not just the first
    // …and the chunks came back WITH their vectors. A re-insert that binds `null::vector` restores a
    // live, browsable, permanently unsearchable document — a silent hole no outcome label would show;
    // a re-insert that stops after the first chunk restores a live, browsable document that is
    // permanently unsearchable and unreadable PAST ITS FIRST HEADING, which no label would show either.
    expect(wire.chunks.get('confluence:a')).toEqual([
      {
        id: 'confluence:a#0',
        document_id: 'confluence:a',
        anchor: 'Export#Nightly',
        ordinal: 0,
        content: 'h1',
        embedding: '[1,0,0]',
        tsv: 'bord berth 泊 h1', // the RESURRECTED title, not the tombstoned one
      },
      {
        id: 'confluence:a#1',
        document_id: 'confluence:a',
        anchor: 'Export#Weekly',
        ordinal: 1,
        content: 'h1-tail',
        embedding: '[0,0,1]',
        tsv: 'bord berth 泊 h1 tail',
      },
    ])
    expect(await store.indexVersion()).toBe(3)
  })

  // The update-path twin of the CREATE-path bind assertion above. It exists because that assertion
  // sat on the create path ALONE, and the on-conflict clause — a second, separately-written copy of
  // the same column list — is the path taken every time an existing document is re-ingested, i.e.
  // the steady state. `source=excluded.url, url=excluded.source` there survived the whole suite.
  it('an UPDATE of a LIVE row assigns every column the on-conflict clause names', async () => {
    const wire = new FakePgWire()
    const store = new PgVectorKbStore(fakePool(wire), 3, 'kb_test')
    await store.upsert(doc('confluence:a', 'h1'))
    expect(await store.upsert(doc('confluence:a', 'h2', v2('h2')))).toBe('updated')
    expect(wire.docs.get('confluence:a')).toEqual(rowV2('h2'))
    expect(await store.indexVersion()).toBe(2)
  })

  // ── the page record (WP-39.6, D8): one additive `facts jsonb` column, written on both arms of the
  // upsert and read back on `get`/`liveDocuments`. The store persists what `front-matter.ts` read; it
  // judges nothing. The transaction shape is unchanged, which the begin…commit log test below pins:
  // a `facts` write added as a statement of its own would fail there rather than here.
  const facts = {
    copyState: 'mirrored' as const,
    origin: 'https://origin/x',
    codePaths: [{ repo: 'agentkit', glob: 'src/**' }],
  }

  it('writes a page record on the create path and reads it back', async () => {
    const wire = new FakePgWire()
    const store = new PgVectorKbStore(fakePool(wire), 3, 'kb_test')
    await store.upsert(doc('confluence:a', 'h1', { facts }))
    // The whole row again, so an added column that displaced a bind fails here too.
    expect(wire.docs.get('confluence:a')).toEqual({ ...rowV1, facts })
    expect((await store.get('confluence:a'))?.facts).toEqual(facts)
    // …and on the browse read as well, which is a second, separately written `select *` consumer.
    expect((await store.liveDocuments())[0].facts).toEqual(facts)
  })

  it('carries a NEW record over the old one on the update path', async () => {
    const wire = new FakePgWire()
    const store = new PgVectorKbStore(fakePool(wire), 3, 'kb_test')
    await store.upsert(doc('confluence:a', 'h1', { facts }))
    const migrated = { ...facts, copyState: 'migrated' as const }
    expect(await store.upsert(doc('confluence:a', 'h2', { ...v2('h2'), facts: migrated }))).toBe(
      'updated',
    )
    expect(wire.docs.get('confluence:a')).toEqual({ ...rowV2('h2'), facts: migrated })
  })

  it('CLEARS the record when the page stops declaring one', async () => {
    const wire = new FakePgWire()
    const store = new PgVectorKbStore(fakePool(wire), 3, 'kb_test')
    await store.upsert(doc('confluence:a', 'h1', { facts }))
    expect(await store.upsert(doc('confluence:a', 'h2'))).toBe('updated')
    // `facts=excluded.facts` and a bound `null`, never a coalesce and never an unbound column: a
    // record whose page no longer declares it must not survive its own deletion, or every check that
    // reads the store keeps passing a page that says nothing any more. This is the fail-OPEN
    // direction of the column, so it is asserted on the row and on the read.
    expect(wire.docs.get('confluence:a')?.facts).toBeNull()
    expect((await store.get('confluence:a'))?.facts).toBeUndefined()
  })

  it('reads a row written BEFORE the column existed exactly as it does today', async () => {
    const wire = new FakePgWire()
    const store = new PgVectorKbStore(fakePool(wire), 3, 'kb_test')
    // A row as a database that has not run the new DDL yet holds it: no `facts` key at all. Every one
    // of the corpus's existing documents is such a row until its source is re-pulled, and one of them
    // reading back differently is exactly the breakage the additive column exists to avoid.
    const legacy: FakeRow = { ...rowV1, id: 'confluence:legacy' }
    delete legacy.facts
    wire.docs.set('confluence:legacy', legacy)

    expect(await store.get('confluence:legacy')).toEqual({
      id: 'confluence:legacy',
      source: 'confluence',
      url: 'https://x/confluence:a',
      title: { de: 'Ahoi', en: 'Anchor', zh: '锚' },
      sourceLang: 'en',
      contentHash: 'h1',
      sourceLastModified: '2026-06-01T00:00:00Z',
      ingestedAt: '2026-06-08T00:00:00Z',
      tombstoned: false,
      path: ['Guides', 'Export'],
      chunks: [],
    })
  })

  // `upsert`'s own doc comment: the whole chunk set is replaced, "never a partial diff". Deleting
  // `delete from kb_chunk` survived the whole suite — in real Postgres that leaves the previous
  // chunking live and searchable with stale content, under a document whose metadata says otherwise.
  // The replacement set is supplied OUT of ordinal order on purpose, with ordinals that are not the
  // array index either. `ordinal` — not array position — is the store's authority for document order:
  // the write binds `c.ordinal` and `get()` sorts by it. Those two are only independent if the fixture
  // can tell them apart, and a fixture whose ordinals are 0,1,2… in array order cannot: `c.ordinal`
  // → the literal `0`, or → the array index, both leave every assertion passing while `order by
  // ordinal` here and `.sort((a, b) => a.ordinal - b.ordinal)` in kb-read.ts degrade to no-ops and
  // the reconstructed document body is served SCRAMBLED to readers and to the answer generator.
  it('an UPDATE REPLACES the whole chunk set rather than adding to it, and reads back by ordinal', async () => {
    const wire = new FakePgWire()
    const store = new PgVectorKbStore(fakePool(wire), 3, 'kb_test')
    await store.upsert(doc('confluence:a', 'h1'))
    await store.upsert(
      doc('confluence:a', 'h2', {
        chunks: [
          {
            id: 'confluence:a#7',
            documentId: 'confluence:a',
            anchor: 'Import#Rewritten',
            ordinal: 4,
            content: 'rewritten tail',
            tokens: ['rewritten'],
            embedding: [0, 1, 0],
          },
          {
            id: 'confluence:a#3',
            documentId: 'confluence:a',
            anchor: 'Import#Head',
            ordinal: 1,
            content: 'rewritten head',
            tokens: ['rewritten'],
            embedding: [1, 1, 0],
          },
        ],
      }),
    )
    // Written in ARRAY order, both of them, and nothing of the previous set is left behind.
    expect(wire.chunks.get('confluence:a')?.map((c) => c.id)).toEqual([
      'confluence:a#7',
      'confluence:a#3',
    ])
    // …and read back in ORDINAL order, which is the reverse. Spelled out in full so a dropped
    // read column fails here too.
    expect((await store.get('confluence:a'))?.chunks).toEqual([
      {
        id: 'confluence:a#3',
        documentId: 'confluence:a',
        anchor: 'Import#Head',
        ordinal: 1,
        content: 'rewritten head',
        tokens: [], // the read path does not round-trip tokens/embeddings — see rowToDoc
        embedding: [],
      },
      {
        id: 'confluence:a#7',
        documentId: 'confluence:a',
        anchor: 'Import#Rewritten',
        ordinal: 4,
        content: 'rewritten tail',
        tokens: [],
        embedding: [],
      },
    ])
  })

  it('still skips an unchanged LIVE row (the resurrection case must not disarm skip-unchanged)', async () => {
    const wire = new FakePgWire()
    const store = new PgVectorKbStore(fakePool(wire), 3, 'kb_test')
    await store.upsert(doc('confluence:a', 'h1'))
    expect(await store.indexVersion()).toBe(1)
    expect(await store.upsert(doc('confluence:a', 'h1'))).toBe('skipped')
    // Absolute again — `toBe(version)` against a baseline read from this same store passes for free
    // under any mutation that pins indexVersion() to a constant.
    expect(await store.indexVersion()).toBe(1) // no bump, and no rewrite
    expect(wire.log.filter((q) => q.startsWith('insert into kb_document'))).toHaveLength(1)
  })

  // Transaction boundaries. The fake models NO atomicity — `begin`/`commit`/`rollback` change none
  // of its state — so what is pinned here is that the statements are SENT, and sent in this order.
  // Without this, deleting `begin` from `upsert` changed nothing observable anywhere in the suite.
  it('wraps every write path in begin…commit, and the skip path too', async () => {
    const wire = new FakePgWire()
    const store = new PgVectorKbStore(fakePool(wire), 3, 'kb_test')

    await store.upsert(doc('confluence:a', 'h1'))
    expect(wire.log).toEqual([
      'begin',
      'select content_hash, tombstoned from kb_document where id = $1 for update',
      expect.stringContaining('insert into kb_document'),
      'delete from kb_chunk where document_id = $1',
      // ONE multi-row insert for the document's two chunks; the row assertions above pin that both
      // chunks arrive through it.
      expect.stringContaining('insert into kb_chunk'),
      'update kb_meta set version = version + 1 where id = 1',
      'commit',
    ])

    // The skip path short-circuits BEFORE any write — but it still has to close its transaction.
    wire.log.length = 0
    expect(await store.upsert(doc('confluence:a', 'h1'))).toBe('skipped')
    expect(wire.log).toEqual([
      'begin',
      'select content_hash, tombstoned from kb_document where id = $1 for update',
      'commit',
    ])

    wire.log.length = 0
    expect(await store.tombstone('confluence:a', '2026-06-09T00:00:00Z')).toBe('tombstoned')
    expect(wire.log).toEqual([
      'begin',
      'select tombstoned from kb_document where id = $1 for update',
      'delete from kb_chunk where document_id = $1',
      'update kb_document set tombstoned = true, ingested_at = $2 where id = $1',
      'update kb_meta set version = version + 1 where id = 1',
      'commit',
    ])

    // …and the idempotent tombstone commits without writing, same shape as the skip.
    wire.log.length = 0
    expect(await store.tombstone('confluence:a', '2026-06-10T00:00:00Z')).toBe('already-tombstoned')
    expect(wire.log).toEqual([
      'begin',
      'select tombstoned from kb_document where id = $1 for update',
      'commit',
    ])
  })

  it('bumpVersion:false leaves the version alone and bumpIndexVersion bumps it once', async () => {
    const wire = new FakePgWire()
    const store = new PgVectorKbStore(fakePool(wire), 3, 'kb_test')
    await store.upsert(doc('confluence:a', 'h1'), { bumpVersion: false })
    await store.upsert(doc('confluence:b', 'h2'), { bumpVersion: false })
    expect(wire.version).toBe(0)
    expect(wire.log.filter((l) => l.startsWith('insert into kb_chunk'))).toHaveLength(2)
    await store.bumpIndexVersion()
    expect(wire.version).toBe(1)
  })

  // The `catch → rollback` arm, which nothing reached before: every previous test drove the wire down
  // a path where no statement fails. What is proven is that the store SENDS `rollback` (and does not
  // send `commit`) and re-throws; that the server then UNDOES the half-written document is a real
  // Postgres property this fake cannot model — see OWED-ON-80.md §5.3.1.
  it('rolls back and re-throws when a mid-transaction statement fails', async () => {
    const wire = new FakePgWire()
    const store = new PgVectorKbStore(fakePool(wire), 3, 'kb_test')
    wire.failOn = /^insert into kb_chunk /
    await expect(store.upsert(doc('confluence:a', 'h1'))).rejects.toThrow(/injected failure/)
    expect(wire.log.at(-1)).toBe('rollback')
    expect(wire.log).not.toContain('commit')
    expect(wire.version).toBe(0) // the version bump comes after the chunk inserts, so it never ran

    wire.failOn = /^update kb_document set /
    await expect(store.tombstone('confluence:a', '2026-06-09T00:00:00Z')).rejects.toThrow(
      /injected failure/,
    )
    expect(wire.log.at(-1)).toBe('rollback')
    expect(wire.log).not.toContain('commit')
  })

  // `asOf()` is the index's freshness stamp. Its statement had a handler on this wire that no test
  // ever executed, so `max(ingested_at)` → `min(ingested_at)` was dead-code drift: a corpus whose
  // freshness reports the OLDEST document it ever saw, which never advances and makes every
  // staleness check say "fresh".
  it('asOf reports the LATEST ingested_at, tombstoned rows included', async () => {
    const wire = new FakePgWire()
    const store = new PgVectorKbStore(fakePool(wire), 3, 'kb_test')
    expect(await store.asOf()).toBe('') // empty corpus → '', never undefined/null

    await store.upsert(doc('confluence:b', 'h1', { ingestedAt: '2026-06-02T00:00:00Z' }))
    await store.upsert(doc('confluence:a', 'h1')) // ingestedAt 2026-06-08
    expect(await store.asOf()).toBe('2026-06-08T00:00:00Z') // max, not min

    // A tombstone must ADVANCE freshness, not regress it — the row it stamps is no longer live, so a
    // `where tombstoned = false` sneaking into this statement would drop the newest stamp entirely.
    await store.tombstone('confluence:a', '2026-06-09T00:00:00Z')
    expect(await store.asOf()).toBe('2026-06-09T00:00:00Z')
  })

  // The systemic reason the sentence above matters: with the store's outcome degraded, cycle 2 of a
  // wrong-branch listing classifies the rows it created on cycle 1 as anything but `created`, the
  // guard's predicate stops matching, and the sweep tombstones the real corpus in silence. Driven
  // through the real KbIngestor over the real PgVectorKbStore code path.
  it('keeps the wipe guard refusing on EVERY cycle when the store is PgVectorKbStore', async () => {
    const store = new PgVectorKbStore(fakePool(new FakePgWire()), 3, 'kb_test')
    const { KbIngestor } = await import('./kb-ingestor')
    const { iterate } = await import('./source-reader')
    const listing = (ids: string[]) => ({
      sources: () => ['confluence' as const],
      pull: () =>
        Promise.resolve({
          mode: 'full' as const,
          changes: iterate(
            ids.map((id) => ({
              id,
              source: 'confluence' as const,
              url: `https://x/${id}`,
              title: { de: 'A', en: 'A', zh: 'A' },
              sourceLang: 'en' as const,
              sourceLastModified: '2026-06-01T00:00:00Z',
              markdown: '# T\n\nbody',
            })),
          ),
          commit: () => {},
        }),
    })
    const clock = () => '2026-06-09T00:00:00Z'
    await new KbIngestor(
      store,
      listing(['confluence:a', 'confluence:b']),
      undefined,
      clock,
    ).ingestAll()

    const errors = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
    const wrongBranch = new KbIngestor(store, listing(['confluence:x']), undefined, clock)
    const cycle1 = await wrongBranch.ingestAll()
    const cycle2 = await wrongBranch.ingestAll()
    const cycle3 = await wrongBranch.ingestAll()
    errors.mockRestore()

    for (const cycle of [cycle1, cycle2, cycle3]) {
      expect(cycle.refusals).toEqual([
        {
          sources: ['confluence'],
          liveDocuments: 2,
          rolledBack: 1,
          explicitlyTombstoned: 0,
          outOfScopeUpdates: 0,
        },
      ])
      expect(cycle.tombstoned).toBe(0)
    }
    expect((await store.liveDocuments()).map((d) => d.id).sort()).toEqual([
      'confluence:a',
      'confluence:b',
    ])
  })
})

// ── the migration itself (WP-39.6, D8), on a pool that records statements instead of running them.
//
// `docs/plans/wp-39.6-write-gate.md` §9 names this the one part of the package that can break KB
// search for everyone: `init()` runs at bootstrap on the live database, so the column has to arrive
// additively, without a hand-run migration, and a second bootstrap must be a no-op. None of that is
// observable through `upsert`, which is why it is tested here rather than on the fake wire: the fake
// refuses DDL outright, and the integration `describe` above only executes where pgvector is
// reachable, which locally it is not.
class RecordingDdlClient {
  readonly log: string[] = []
  // Fault injection for the two arms of `runIdempotentDdl`: a lost catalog race, which the bootstrap
  // must survive, and a real refusal, which it must not.
  failOn: { pattern: RegExp; error: unknown } | null = null

  query(sql: string): Promise<{ rows: [] }> {
    const q = sql.replace(/\s+/g, ' ').trim().toLowerCase()
    this.log.push(q)
    if (this.failOn?.pattern.test(q)) {
      return Promise.reject(this.failOn.error)
    }
    return Promise.resolve({ rows: [] })
  }
}

function recordingPool(client: RecordingDdlClient): Pool {
  const query = (sql: string) => client.query(sql)
  return {
    on: () => undefined,
    query,
    connect: () => Promise.resolve({ query, release: () => undefined }),
  } as unknown as Pool
}

function pgError(code: string, message: string): DatabaseError {
  const error = new DatabaseError(message, 0, 'error')
  error.code = code
  return error
}

describe('PgVectorKbStore.init: the facts column is added additively (recording pool, no database)', () => {
  const ALTER = 'alter table kb_document add column if not exists facts jsonb'

  it('adds the column, AFTER the table it alters', async () => {
    const client = new RecordingDdlClient()
    await new PgVectorKbStore(recordingPool(client), 64, 'kb_test').init()

    const alter = client.log.indexOf(ALTER)
    const create = client.log.findIndex((q) =>
      q.startsWith('create table if not exists kb_document'),
    )
    expect(create).toBeGreaterThan(-1)
    // Ordered, not merely present: an alter that ran before the create would fail on a fresh
    // deployment, which is the one place nobody would notice until the first bootstrap of a new
    // environment. `if not exists` is what makes the second bootstrap a no-op instead of an error,
    // i.e. what makes this a migration nobody has to run by hand.
    expect(alter).toBeGreaterThan(create)
  })

  it('survives losing the duplicate-column race against another bootstrap', async () => {
    const client = new RecordingDdlClient()
    client.failOn = {
      pattern: /^alter table kb_document/,
      // 42701 duplicate_column: `add column if not exists` checks the catalog and inserts into it
      // non-atomically, so two workers bootstrapping the same database at once is a hard error for
      // the loser (see core/db/ddl.ts). The column exists either way, so the bootstrap continues.
      error: pgError('42701', 'column "facts" of relation "kb_document" already exists'),
    }
    await expect(
      new PgVectorKbStore(recordingPool(client), 64, 'kb_test').init(),
    ).resolves.toBeUndefined()
    // …and it went on to finish the rest of the bootstrap rather than stopping at the alter.
    expect(client.log.at(-1)).toBe(
      'insert into kb_meta (id, version) values (1, 0) on conflict (id) do nothing',
    )
  })

  it('FAILS the bootstrap when the alter is refused for a real reason', async () => {
    const client = new RecordingDdlClient()
    client.failOn = {
      pattern: /^alter table kb_document/,
      error: pgError('42501', 'permission denied for table kb_document'),
    }
    // Loudly, and this is the fail-closed direction that matters: a column that silently is not there
    // reads back as 'this page declares no record' for every page in the corpus, and every check that
    // asks the store whether a page is mirrored or where it came from then answers on data the
    // database never had.
    await expect(new PgVectorKbStore(recordingPool(client), 64, 'kb_test').init()).rejects.toThrow(
      /permission denied/,
    )
  })
})

// ── the corpus statistics BM25 needs, read once per (index version, visibility filter).
//
// They used to be a CTE inside the search statement, i.e. one full scan of every visible chunk PER
// SEARCH, and `multiQuerySearch` fans one question out into up to four variants, so one question paid
// for four scans of the same unchanged corpus. Tested on a recording pool rather than against pgvector
// because what is asserted is how many statements leave the store and with which binds, which no
// ranking assertion can show and which the fake wire above refuses outright (it does not model
// `searchCandidates`' SQL at all).
class SearchRecordingWire {
  version = 0
  readonly log: string[] = []
  readonly searchParams: unknown[][] = []
  corpusReads = 0
  failCorpus = false

  query(sql: string, params: unknown[] = []): Promise<{ rows: unknown[] }> {
    const q = sql.replace(/\s+/g, ' ').trim().toLowerCase()
    this.log.push(q)
    if (q === 'select version from kb_meta where id = 1') {
      return Promise.resolve({ rows: [{ version: String(this.version) }] })
    }
    // Matched on the aggregate rather than on a prefix: a statistics read that stopped averaging
    // `length(c.tsv)` must land here as an unrecognised statement instead of being counted.
    if (/^select count\(\*\)::float8 as chunks, coalesce\(avg\(length\(c\.tsv\)\), 0\)/.test(q)) {
      this.corpusReads++
      return this.failCorpus
        ? Promise.reject(new Error('corpus read failed'))
        : Promise.resolve({ rows: [{ chunks: 12, avg_len: 30 }] })
    }
    if (q.startsWith('with corpus as')) {
      this.searchParams.push(params)
      return Promise.resolve({ rows: [] })
    }
    throw new Error(`SearchRecordingWire: unrecognised statement — ${q}`)
  }
}

function searchPool(wire: SearchRecordingWire): Pool {
  const query = (sql: string, params?: unknown[]) => wire.query(sql, params)
  return {
    on: () => undefined,
    query,
    connect: () => Promise.resolve({ query, release: () => undefined }),
  } as unknown as Pool
}

describe('PgVectorKbStore.searchCandidates: corpus statistics (recording pool, no database)', () => {
  const OPEN = { governedSources: [] as string[], visibleDocIds: [] as string[] }
  const ask = (...tokens: string[]) => ({ tokens, embedding: [0, 0, 0], limit: 5 })

  it('reads the corpus ONCE for repeated searches at one index version, and binds it into each', async () => {
    const wire = new SearchRecordingWire()
    const store = new PgVectorKbStore(searchPool(wire), 3, 'kb_test')
    await store.searchCandidates(ask('webdb'), OPEN, 5)
    await store.searchCandidates(ask('abrechnung'), OPEN, 5)
    expect(wire.corpusReads).toBe(1)
    // Both searches, not just the first, were given the real numbers. A cache that answered the second
    // one with zeroes would empty its lexical leg (`lex_scored`'s `avg_len > 0` guard) and degrade it
    // to a vector-only search with nothing to show for it.
    expect(wire.searchParams).toHaveLength(2)
    for (const params of wire.searchParams) {
      expect(params.slice(6)).toEqual([12, 30])
    }
  })

  it('reads it again once the index version moves', async () => {
    const wire = new SearchRecordingWire()
    const store = new PgVectorKbStore(searchPool(wire), 3, 'kb_test')
    await store.searchCandidates(ask('webdb'), OPEN, 5)
    // An ingest landed: IDF and the average length are now over a different corpus, and serving the
    // old ones would rank the new documents against the old distribution.
    wire.version = 1
    await store.searchCandidates(ask('webdb'), OPEN, 5)
    expect(wire.corpusReads).toBe(2)
  })

  it('never serves one caller the statistics of another caller visibility', async () => {
    const wire = new SearchRecordingWire()
    const store = new PgVectorKbStore(searchPool(wire), 3, 'kb_test')
    // The statistics are taken over what THIS caller may see (IDF over hidden rows would leak their
    // distribution into the visible ranking), so a grant that widens the visible corpus has to be part
    // of the key. Same index version, same question, three filters: three reads.
    await store.searchCandidates(ask('webdb'), OPEN, 5)
    await store.searchCandidates(
      ask('webdb'),
      { governedSources: ['gitlab'], visibleDocIds: [] },
      5,
    )
    await store.searchCandidates(
      ask('webdb'),
      { governedSources: ['gitlab'], visibleDocIds: ['sec'] },
      5,
    )
    expect(wire.corpusReads).toBe(3)
  })

  it('lets four concurrent variants of ONE question share a single corpus read', async () => {
    const wire = new SearchRecordingWire()
    const store = new PgVectorKbStore(searchPool(wire), 3, 'kb_test')
    // `multiQuerySearch` issues its variants with `Promise.all`, so none of them has finished when the
    // next starts. Caching the settled value alone would let all four scan the corpus and would leave
    // the very case this exists for unimproved; what is cached is the PROMISE.
    await Promise.all([
      store.searchCandidates(ask('was', 'ist', 'die', 'webdb'), OPEN, 5),
      store.searchCandidates(ask('was', 'ist', 'die', 'webdb'), OPEN, 5),
      store.searchCandidates(ask('webdb'), OPEN, 5),
      store.searchCandidates(ask('webdb', 'definition'), OPEN, 5),
    ])
    expect(wire.corpusReads).toBe(1)
    expect(wire.searchParams).toHaveLength(4)
  })

  it('reads nothing at all for a search with no query terms', async () => {
    const wire = new SearchRecordingWire()
    const store = new PgVectorKbStore(searchPool(wire), 3, 'kb_test')
    // The lexical leg is the only consumer of these numbers and it produces nothing without terms, so
    // a vector-only search must not pay for the scan, nor for the version read that guards it.
    await store.searchCandidates(ask(), OPEN, 5)
    expect(wire.corpusReads).toBe(0)
    expect(wire.log).not.toContain('select version from kb_meta where id = 1')
    expect(wire.searchParams).toHaveLength(1)
    expect(wire.searchParams[0].slice(6)).toEqual([0, 0])
  })

  it('does not cache a FAILED corpus read', async () => {
    const wire = new SearchRecordingWire()
    const store = new PgVectorKbStore(searchPool(wire), 3, 'kb_test')
    wire.failCorpus = true
    // A cached rejection would turn one failed statement into a permanently failing store for that
    // filter until the next ingest bumped the version.
    await expect(store.searchCandidates(ask('webdb'), OPEN, 5)).rejects.toThrow(
      /corpus read failed/,
    )
    wire.failCorpus = false
    await expect(store.searchCandidates(ask('webdb'), OPEN, 5)).resolves.toEqual([])
    expect(wire.corpusReads).toBe(2)
  })
})
