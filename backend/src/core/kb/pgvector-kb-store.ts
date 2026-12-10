import { Logger, OnApplicationShutdown, OnModuleInit } from '@nestjs/common'
import { Pool } from 'pg'
import type { PoolClient } from 'pg'
import type { PageFacts } from './front-matter'
import { BM25_B, BM25_K1, BM25_LENGTH_FLOOR_RATIO, RRF_K } from './hybrid-search'
import type { HybridQuery } from './hybrid-search'
import type { TombstoneOutcome, UpsertOutcome } from './kb-index'
import type { KbChunk, KbDocument, SearchLeg, TrilingualTitle } from './kb-shape'
import type { KbStore, ScoredCandidate, VisibilityFilter } from './kb-store'
import { toHit } from './search-hit'
import { runIdempotentDdl } from '../db/ddl'
import { pinSearchPath, searchPathSql } from '../db/schema-guard'
import { sha256Hex } from '../util/sha256'

// Task 3 lands only `init()` + `assertEmbedderDimension()`; Task 4 adds the write/read-metadata
// KbStore methods (get/upsert/tombstone/liveDocuments/indexVersion/asOf). Task 5 adds `search`:
// a cosine-ANN query over `kb_chunk.embedding` with the visibility filter pushed into the WHERE clause
// (never post-filtered in JS — the whole point of a real store over the in-memory one is that
// governance doesn't require pulling ungranted rows across the wire at all). Sub-project B (this)
// adds the lexical (`tsv`/GIN) leg alongside the vector leg, RRF-fused in one SQL statement.

// Row shapes for the raw `pg` reads in get/liveDocuments — mirrors the `kb_document`/`kb_chunk`
// columns 1:1 so `rowToDoc` below can be typed instead of taking `any`.
interface KbDocumentRow {
  id: string
  source: string
  url: string
  title: TrilingualTitle
  source_lang: 'de' | 'en' | 'zh'
  content_hash: string
  source_last_modified: string
  ingested_at: string
  tombstoned: boolean
  path: string[] | null
  // The page's own front-matter record (WP-39.6, D8), jsonb, which `pg` hands back already parsed.
  // Typed as `PageFacts` because this column is written by `upsert` below and by nothing else, from a
  // value `parseFrontMatter` produced; the store persists that judgement and never re-makes it.
  // `null` for every page that declares none of the three keys, which was every page of the trees
  // ingested today when this was measured (`kb-shape.ts`, the comment on `KbDocument.facts`), and
  // MISSING from the row on a database whose bootstrap has not run the `add column` yet.
  facts: PageFacts | null
}

interface KbChunkReadRow {
  id: string
  document_id: string
  anchor: string
  ordinal: number
  content: string
}

// The two corpus-wide numbers BM25's IDF and length normalisation need, read by their own statement
// (see `corpusStats`) instead of by a CTE inside every search.
interface CorpusStats {
  chunks: number
  avgLen: number
}

// Ceiling on the corpus-statistics cache, which is keyed by the visibility filter and therefore by
// the caller: one entry per distinct filter at one index version. FIFO and small for the same reason
// KbSearchService bounds its own cache that way (see MAX_CACHE_ENTRIES there): the entries are worth
// a scan each, an LRU would let whoever can repeat a search cheapest decide what stays resident, and
// a version bump drops the whole generation anyway.
const MAX_CORPUS_CACHE_ENTRIES = 16

interface SearchRow {
  chunk_id: string
  document_id: string
  anchor: string
  ordinal: number
  content: string
  source: string
  title: TrilingualTitle
  url: string
  score: number
  on_vector: boolean
  on_lexical: boolean
}

// NOTE: `SearchHit.score` here is raw cosine similarity (~0..1), whereas InMemoryKbStore's
// SearchHit.score is an RRF-fused value from lexical+vector legs — SearchHit.score is
// implementation-relative and must NOT be compared across KbStore backends.
export class PgVectorKbStore implements KbStore, OnModuleInit, OnApplicationShutdown {
  // Corpus statistics per visibility filter, all of them belonging to ONE index version. The PROMISE
  // is cached, not the value: `multiQuerySearch` fans one question out into up to four variants with
  // `Promise.all`, so caching the settled value alone would still let all four scan the corpus before
  // the first of them finishes, which is the exact case this exists for.
  private readonly corpusCache = new Map<string, Promise<CorpusStats>>()
  // The index version every entry in `corpusCache` was read at. -1 is "nothing cached yet" and is
  // outside the range of a real version (which starts at 0), the same convention KbSearchService uses.
  private corpusCachedVersion = -1
  private readonly logger = new Logger(PgVectorKbStore.name)

  constructor(
    private readonly pool: Pool,
    private readonly dim: number,
    private readonly schema: string = 'public',
  ) {
    // Pin search_path on every pooled connection so all later unqualified SQL (Tasks 4/5)
    // resolves against `schema` instead of whatever the connection's default happens to be.
    pinSearchPath(this.pool, this.schema, 'KB schema')
  }

  async onModuleInit(): Promise<void> {
    await this.init()
  }

  // Same reason as DatabaseModule: an un-ended pool keeps idle sockets, and the process, alive.
  async onApplicationShutdown(): Promise<void> {
    if (!this.pool.ended) await this.pool.end()
  }

  // Idempotent DDL, run at bootstrap (repo convention: feature modules create their own tables).
  // Runs on one dedicated client so statement ordering is deterministic even before the schema
  // exists (the schema must be created — and search_path pinned to it — before the tables land).
  async init(): Promise<void> {
    const client = await this.pool.connect()
    try {
      await runIdempotentDdl(client, 'create extension if not exists vector')
      await runIdempotentDdl(client, `create schema if not exists "${this.schema}"`)
      await client.query(searchPathSql(this.schema, 'KB schema'))
      await this.alignChunkDimension(client)
      await runIdempotentDdl(
        client,
        `
        create table if not exists kb_document (
          id text primary key,
          source text not null,
          url text,
          title jsonb not null,
          source_lang text,
          content_hash text not null,
          source_last_modified text,
          ingested_at text not null,
          tombstoned boolean not null default false,
          path text[]
        )`,
      )
      // The page's front-matter record (WP-39.6, D8), added rather than declared inside the `create
      // table` above: this bootstrap runs against a database that already holds the corpus, so a
      // column named only in the create would arrive on a fresh deployment and never on the live one.
      // `add column if not exists` gets it there on the next bootstrap with no migration to run by
      // hand, is a no-op on every bootstrap after that, and through `runIdempotentDdl` it also
      // tolerates losing the catalog race (42701) against a second process starting at the same time.
      // Additive and nullable on purpose: every existing row reads back exactly as it did before
      // (`rowToDoc` turns `null` into an absent field), so no document is re-ingested for this.
      await runIdempotentDdl(client, 'alter table kb_document add column if not exists facts jsonb')
      await runIdempotentDdl(
        client,
        `
        create table if not exists kb_chunk (
          id text primary key,
          document_id text not null references kb_document(id) on delete cascade,
          anchor text,
          ordinal int,
          content text,
          embedding vector(${this.dim}),
          tsv tsvector
        )`,
      )
      await runIdempotentDdl(
        client,
        'create index if not exists kb_chunk_hnsw on kb_chunk using hnsw (embedding vector_cosine_ops)',
      )
      await runIdempotentDdl(
        client,
        'create index if not exists kb_chunk_tsv on kb_chunk using gin (tsv)',
      )
      await runIdempotentDdl(
        client,
        'create index if not exists kb_chunk_doc on kb_chunk (document_id)',
      )
      await runIdempotentDdl(
        client,
        `
        create table if not exists kb_meta (id int primary key default 1, version bigint not null default 0)`,
      )
      await client.query(
        'insert into kb_meta (id, version) values (1, 0) on conflict (id) do nothing',
      )
    } finally {
      client.release()
    }
  }

  // The embedding column's width is fixed when `kb_chunk` is created, and the `create table if not
  // exists` above leaves an existing one alone — so a deployment that swaps the embedder (the 64-dim
  // mock for e5-large's 1024) keeps the old column, and EVERY pull then fails with `expected 64
  // dimensions, not 1024` while the Pod stays Ready and the corpus keeps serving its stale answers.
  // The corpus is a derived cache: each document carries the source it came from, and the ingest
  // sweep re-fetches and re-embeds all of them. So the column is widened and the corpus dropped
  // rather than converted — there is no way to turn a 64-dim vector into the 1024-dim one the new
  // model would have produced, and keeping the rows is what blocks the `alter`.
  private async alignChunkDimension(client: PoolClient): Promise<void> {
    const { rows } = await client.query<{ type: string }>(
      `select format_type(a.atttypid, a.atttypmod) as type
         from pg_attribute a
         join pg_class c on c.oid = a.attrelid
         join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = $1 and c.relname = 'kb_chunk' and a.attname = 'embedding'`,
      [this.schema],
    )
    const current = Number(/^vector\((\d+)\)$/.exec(rows[0]?.type ?? '')?.[1])
    if (!Number.isInteger(current) || current === this.dim) {
      return
    }
    this.logger.warn(
      `KB embedding column is vector(${current}) but KB_PG_VECTOR_DIM is ${this.dim} — dropping the ` +
        'corpus and widening the column. Every document is re-fetched and re-embedded from its ' +
        'source by the next ingest; KB search answers from an empty corpus until that finishes.',
    )
    // The HNSW index is built for the old width and would refuse the `alter`; the `create index if
    // not exists` in `init` puts it back on the new column.
    await client.query('drop index if exists kb_chunk_hnsw')
    await client.query('truncate table kb_chunk, kb_document')
    await client.query(`alter table kb_chunk alter column embedding type vector(${this.dim})`)
    // `kb_meta` is created further down in `init`, so on a corpus left behind by a bootstrap that
    // died halfway it need not exist yet.
    await client.query(
      `do $$ begin
         if to_regclass('kb_meta') is not null then
           update kb_meta set version = version + 1 where id = 1;
         end if;
       end $$`,
    )
  }

  // Guards against "pgvector configured but embedder still the 64-dim mock" (or a swapped model).
  assertEmbedderDimension(embedderDim: number): void {
    if (embedderDim !== this.dim) {
      throw new Error(
        `KB embedder dimension ${embedderDim} != KB_PG_VECTOR_DIM ${this.dim} — vectors would be rejected`,
      )
    }
  }

  // pgvector has no bind-param vector type in `pg`; the `[a,b,c]` literal cast via `$n::vector` is the
  // documented interop path (DESIGN-0014-C §pgvector store).
  private vectorLiteral(v: number[]): string {
    return `[${v.join(',')}]`
  }

  // Transactional (single connection, one `begin`/`commit`): skip-unchanged short-circuits before any
  // write; otherwise the document row is upserted, its whole chunk set is replaced (delete + re-insert,
  // never a partial diff — the no-torn-reads contract from KbIndex carries over as no-torn-writes here),
  // and the index version is bumped once. A `for update` row lock on the existing document serializes
  // concurrent upserts of the same id so the "existing" read used for the outcome decision can't race.
  async upsert(doc: KbDocument, options?: { bumpVersion?: boolean }): Promise<UpsertOutcome> {
    const client = await this.pool.connect()
    try {
      await client.query('begin')
      const existing = await client.query<{ content_hash: string; tombstoned: boolean }>(
        'select content_hash, tombstoned from kb_document where id = $1 for update',
        [doc.id],
      )
      const row = existing.rows[0]
      // Skip-unchanged compares the SOURCE CONTENT and nothing about how that content was indexed, so
      // a change to the `tsv` recipe below (or to `tokenize()`, or to the embedder) does not reach the
      // chunks already in the database: the page hashes the same, this answers 'skipped', and the old
      // lexemes stay for ever. Re-indexing is therefore an OPERATOR step, not something a deploy does
      // on its own, and it is two deletes in two different databases:
      //   * `delete from kb_document` in the KB schema (`KB_PG_SCHEMA`) of `KB_PG_DB`, which takes the
      //     chunks with it through `on delete cascade` and the tombstoned rows too;
      //   * `delete from kb_source_state` on the application pool, because every SourceReader answers
      //     `mode: 'unchanged'` while its committed fingerprint still matches the source (see
      //     gitlab-source-reader.ts). Without this one the next refresh lists nothing and leaves the
      //     corpus empty, which is the worse outcome of the two.
      // Then one refresh cycle, which re-lists every source and writes every document as 'created'.
      // The full-pull wipe guard does not fire on it (it refuses an empty LISTING, not an empty
      // table), but searches answer `index-empty` until the pull finishes.
      //
      // Making this comparison carry an index-format marker instead would self-heal it. Deliberately
      // NOT done here: it would rewrite the whole corpus on the next pull of every deployment without
      // anyone asking for it, and it would give this store a skip rule that KbIndex/InMemoryKbStore
      // do not have, so the two stores would answer different outcomes for the same document.
      if (row && !row.tombstoned && row.content_hash === doc.contentHash) {
        await client.query('commit')
        return 'skipped'
      }
      await client.query(
        `insert into kb_document
           (id, source, url, title, source_lang, content_hash, source_last_modified, ingested_at, tombstoned, path, facts)
         values ($1,$2,$3,$4,$5,$6,$7,$8,false,$9,$10)
         on conflict (id) do update set
           source=excluded.source, url=excluded.url, title=excluded.title, source_lang=excluded.source_lang,
           content_hash=excluded.content_hash, source_last_modified=excluded.source_last_modified,
           ingested_at=excluded.ingested_at, tombstoned=false, path=excluded.path, facts=excluded.facts`,
        [
          doc.id,
          doc.source,
          doc.url,
          JSON.stringify(doc.title),
          doc.sourceLang,
          doc.contentHash,
          doc.sourceLastModified,
          doc.ingestedAt,
          doc.path ?? null,
          // `excluded.facts` on the update arm, so a page that no longer declares a record clears the
          // one it used to have. Coalescing the old value in (or leaving the column out of the
          // clause) would keep a deleted record alive in the store, and every check that reads it
          // would go on passing a page that says nothing any more.
          //
          // Whether an absent record means `undefined` or `{}` is decided in `buildDocument`, not
          // here: two places deciding it is how they come to disagree.
          doc.facts ? JSON.stringify(doc.facts) : null,
        ],
      )
      await client.query('delete from kb_chunk where document_id = $1', [doc.id])
      if (doc.chunks.length > 0) {
        // One multi-row statement per document (unnest of parallel arrays) instead of one per chunk.
        // The chunk's OWN tokens, not its raw text. The query side is tokenized by `tokenize()`
        // (embedding.ts) and Postgres' parser is a DIFFERENT tokenizer, so an index built from raw
        // text is read with lexemes the writer never produced. They disagree wherever `tokenize()`
        // folds its cross-lingual alias table: 'abrechnung' folds to 'billing', so the German
        // question 'Wie laeuft die Abrechnung?' arrived here as the lexeme `billing`, matched no
        // German page and matched the English pages that literally write "billing". The lexical
        // leg returned the WRONG documents rather than none, in this corpus' own vocabulary. They
        // disagree outside the table too (measured against the server): raw text indexes
        // 'kube-cockpit' as three lexemes and '7.10.2614' as one, while `tokenize()` emits
        // ['kube','cockpit'] and ['7','10','2614'], forms no query token can ever match.
        // InMemoryKbStore scores both sides with `tokenize()` and always has, which is why this
        // was invisible in every local run and real in the container stack.
        //
        // Joining with spaces really does round-trip: `tokenize()` emits only \p{L}/\p{N} runs, and
        // the 'simple' configuration indexes one lexeme per run with no stopword list of its own
        // (both measured), so the stored lexeme set IS the token set.
        //
        // The three title languages survive the move because `KbChunk.tokens` already carries them
        // ahead of the body (kb-ingestor.ts builds them from title + content so "a title-only term
        // still retrieves the document"), and they now survive it in ONE recipe instead of two that
        // can drift. A caller handing us empty `tokens` writes a lexically invisible chunk, which
        // is exactly the chunk InMemoryKbStore's lexical leg would never return either, and the
        // ingest path cannot produce one (`buildDocument` fills `tokens` and `embedding` together,
        // and pgvector rejects the empty vector such a caller would carry).
        await client.query(
          `insert into kb_chunk (id, document_id, anchor, ordinal, content, embedding, tsv)
           select u.id, $2, u.anchor, u.ordinal, u.content, u.embedding::vector, to_tsvector('simple', u.tokens)
           from unnest($1::text[], $3::text[], $4::int[], $5::text[], $6::text[], $7::text[])
             as u(id, anchor, ordinal, content, embedding, tokens)`,
          [
            doc.chunks.map((c) => c.id),
            doc.id,
            doc.chunks.map((c) => c.anchor),
            doc.chunks.map((c) => c.ordinal),
            doc.chunks.map((c) => c.content),
            doc.chunks.map((c) => this.vectorLiteral(c.embedding)),
            doc.chunks.map((c) => c.tokens.join(' ')),
          ],
        )
      }
      if (options?.bumpVersion !== false) {
        await client.query('update kb_meta set version = version + 1 where id = 1')
      }
      await client.query('commit')
      return row && !row.tombstoned ? 'updated' : 'created'
    } catch (e) {
      await client.query('rollback')
      throw e
    } finally {
      client.release()
    }
  }

  // Soft-delete: keep the row (so a later re-create resurrects cleanly), clear its chunks, flag
  // tombstoned. Idempotent — a document that's already tombstoned bumps nothing.
  async tombstone(id: string, ingestedAt: string): Promise<TombstoneOutcome> {
    const client = await this.pool.connect()
    try {
      await client.query('begin')
      const existing = await client.query<{ tombstoned: boolean }>(
        'select tombstoned from kb_document where id = $1 for update',
        [id],
      )
      const row = existing.rows[0]
      if (!row) {
        await client.query('commit')
        return 'absent'
      }
      if (row.tombstoned) {
        await client.query('commit')
        return 'already-tombstoned'
      }
      await client.query('delete from kb_chunk where document_id = $1', [id])
      await client.query(
        'update kb_document set tombstoned = true, ingested_at = $2 where id = $1',
        [id, ingestedAt],
      )
      await client.query('update kb_meta set version = version + 1 where id = 1')
      await client.query('commit')
      return 'tombstoned'
    } catch (e) {
      await client.query('rollback')
      throw e
    } finally {
      client.release()
    }
  }

  // One bump for a whole ingest batch whose `upsert`s passed `bumpVersion: false`.
  async bumpIndexVersion(): Promise<void> {
    await this.pool.query('update kb_meta set version = version + 1 where id = 1')
  }

  async indexVersion(): Promise<number> {
    const r = await this.pool.query<{ version: string }>('select version from kb_meta where id = 1')
    return Number(r.rows[0]?.version ?? 0)
  }

  // Max ingestedAt across ALL rows, live and tombstoned — mirrors KbIndex.asOf() (a tombstone
  // advances index freshness too, it must not regress `asOf` back toward '').
  async asOf(): Promise<string> {
    const r = await this.pool.query<{ max: string | null }>(
      'select max(ingested_at) as max from kb_document',
    )
    return r.rows[0]?.max ?? ''
  }

  async get(id: string): Promise<KbDocument | undefined> {
    const d = await this.pool.query<KbDocumentRow>(
      'select * from kb_document where id = $1 and tombstoned = false',
      [id],
    )
    if (d.rows.length === 0) {
      return undefined
    }
    const c = await this.pool.query<KbChunkReadRow>(
      'select id, document_id, anchor, ordinal, content from kb_chunk where document_id = $1 order by ordinal',
      [id],
    )
    return this.rowToDoc(d.rows[0], c.rows)
  }

  // The browse/getDocument read path (DESIGN-0003) — every live document's metadata, no chunk bodies
  // (the consumers of this method render/browse titles, they don't need chunk content).
  async liveDocuments(): Promise<KbDocument[]> {
    const d = await this.pool.query<KbDocumentRow>(
      'select * from kb_document where tombstoned = false',
    )
    return d.rows.map((r) => this.rowToDoc(r, []))
  }

  // The read-path form of the same question (see KbStore.liveDocumentCount): a count, so a wiped
  // corpus can be detected without dragging every document row across the wire on a search.
  async liveDocumentCount(): Promise<number> {
    const r = await this.pool.query<{ n: string }>(
      'select count(*)::bigint as n from kb_document where tombstoned = false',
    )
    return Number(r.rows[0]?.n ?? 0)
  }

  // See KbStore.hasLiveDocumentWithIdPrefix. `left(...) = $1` rather than LIKE, so a `_` or `%` in
  // the prefix stays literal; the visibility clause is the one `searchCandidates` uses.
  async hasLiveDocumentWithIdPrefix(prefix: string, filter: VisibilityFilter): Promise<boolean> {
    const r = await this.pool.query(
      `select 1 from kb_document d
         where d.tombstoned = false
           and length(d.id) > length($1) and left(d.id, length($1)) = $1
           and (d.source <> all($2::text[]) or d.id = any($3::text[]))
         limit 1`,
      [prefix, filter.governedSources, filter.visibleDocIds],
    )
    return r.rows.length > 0
  }

  // Two-leg hybrid retrieval fused with reciprocal-rank fusion, in one SQL statement:
  //   - vec_ranked: cosine-ANN over the HNSW index, visibility pushed into WHERE, the same relevance
  //     floor `(1 - dist) > 0` as before; keeps its top-RRF_K by nearest distance.
  //   - lex_ranked: BM25 over the `tsv`/GIN leg, the same scoring family, the same constants and,
  //     since `upsert` builds `tsv` out of `KbChunk.tokens`, the same TOKENIZER as InMemoryKbStore's
  //     lexical leg (see `lexicalScore` in hybrid-search.ts, whose BM25_* this imports); keeps its
  //     top-RRF_K. Built below out of three parts. What the two legs share is the judgement, not the
  //     number, and the two deviations that remain are both known and both in the tf/length terms:
  //     `ts_rank_cd` stops counting at the 255 positions a tsvector stores (measured: 300 occurrences
  //     of one lexeme rank 255), so a term repeated more often than that saturates here and not there,
  //     and the length unit differs (see `corpus` below). Neither reorders the measured case, which is
  //     what the parity spec asserts and all it asserts.
  // The two legs RRF-fuse via a FULL OUTER JOIN on chunk id (RRF_K shared with in-memory hybridSearch);
  // the outer select rejoins kb_chunk/kb_document on the surviving ids and reports each hit's OWN cosine
  // as the score (a real value for every row, lexical-only included) — "rank by RRF, confidence by
  // cosine". Score is raw cosine (~0..1), NOT the RRF value; see the class note about cross-backend
  // score scales.
  //
  // Why the lexical leg is no longer a plain `ts_rank_cd` over the OR-joined query: that ranks by the
  // total number of query-token occurrences with every token weighing the same, which is the defect
  // hybrid-search.ts was fixed for, measured on the German question 'Was ist die webDB?'. On this
  // store's own SQL it is the same arithmetic: against a chunk of that corpus, the OR query's cover
  // density is literally was + ist + die + webdb, so a chunk full of articles that never names the
  // term outranks the section that defines it. Postgres full text search has no notion of how rare a
  // term is, and no normalisation flag supplies one, so the corpus statistic is computed here:
  //   - corpus: how many visible chunks there are and how long one is on average. Over the visible
  //     corpus, not the whole table, for the reason hybridSearchCandidates gives: IDF taken over
  //     hidden rows would leak their distribution into the visible ranking. Read by its own statement
  //     and cached per (index version, visibility filter) rather than computed as a CTE inside every
  //     search: see `corpusStats`. Length is `length(tsvector)`, i.e. the number of DISTINCT lexemes
  //     (measured: `to_tsvector('simple','die webdb ist die geteilte datenbank die webdb')` has length
  //     5, not 8), which is the document length Postgres' own normalisation flags 8/16 are defined
  //     over, while measuring `content` instead costs a detoast of every row in the corpus (measured:
  //     138ms against 29ms over 20k chunks). That is a REAL deviation from the in-memory leg, whose
  //     length is the token count WITH repeats, and not a unit that cancels: both sides divide by
  //     their own average, so both ratios are dimensionless, but a chunk that repeats its terms has
  //     fewer distinct lexemes than tokens and so looks shorter here than it does there. The direction
  //     is known and bounded (repetition is penalised slightly less on this store), and closing it
  //     needs a stored token count, i.e. a column and a re-index.
  //   - lex_tf: one row per (chunk, query term). `ts_rank_cd` with unit weights and a single-lexeme
  //     query returns exactly that lexeme's term frequency (verified against the server: 1.0 per
  //     occurrence, saturating at the 255 positions a tsvector stores), so Postgres supplies the tf
  //     and nothing here counts words by hand. The scan is driven by the OR query so each candidate
  //     row is fetched once and scored for every term off that one fetch.
  //   - lex_weighted/lex_scored: document frequency as a window over those rows (a chunk holding a
  //     term is in the pool by construction, so this IS the corpus-wide holder count), then the same
  //     `idf * saturating tf with length normalisation` sum as `lexicalScore`, with BM25_LENGTH_FLOOR_RATIO
  //     keeping a heading from outscoring the body beneath it.
  // Ties resolve the way hybridSearchCandidates resolves them, on the lexical leg and on the fused
  // list: longer chunk first, id last, so a flat band is no longer ordered alphabetically and a
  // heading no longer sits above the section it introduces. The vector leg's inner select keeps plain
  // nearest-first (its ORDER BY is what the HNSW index answers, a second sort key there would cost the
  // ANN scan); the id tie-break is applied one level up, on the RRF_K rows it returned. Ties that
  // straddle the RRF_K cutoff may now keep a different row than the old `distance, id` order did.
  async searchCandidates(
    query: HybridQuery,
    filter: VisibilityFilter,
    limit: number,
    indexVersion?: number,
  ): Promise<ScoredCandidate[]> {
    if (limit <= 0) {
      return []
    }
    const vec = this.vectorLiteral(query.embedding)
    // tokenize() emits only \p{L}/\p{N} lexemes (no tsquery operators), so OR-joining is injection-safe.
    // Empty → to_tsquery('simple','') matches nothing → fusion degrades to the vector leg (no regression).
    // Deduplicated the way `lexicalScore` reads its query tokens through a Set: a token repeated in
    // the question is one term, not two, and would otherwise count twice in both tf and IDF.
    const tokens = [...new Set(query.tokens.filter((t) => /^[\p{L}\p{N}]+$/u.test(t)))]
    const tsquery = tokens.join(' | ')
    // The lexical leg is the only consumer of these two numbers and it produces nothing without query
    // terms, so a token-free (vector-only) search must not pay for the scan. Zeroes take the same path
    // an empty corpus takes: `lex_scored`'s `avg_len > 0` guard empties the leg and fusion degrades to
    // the vector leg, which is what an empty `tsquery` does anyway.
    const corpus =
      tokens.length > 0 ? await this.corpusStats(filter, indexVersion) : { chunks: 0, avgLen: 0 }
    const res = await this.pool.query<SearchRow>(
      `with corpus as (
         select $7::float8 as chunks, $8::float8 as avg_len
       ),
       vec_nearest as (
         select c.id as chunk_id, c.embedding <=> $1::vector as dist
         from kb_chunk c
         join kb_document d on d.id = c.document_id
         where d.tombstoned = false
           and (d.source <> all($2::text[]) or d.id = any($3::text[]))
           and (1 - (c.embedding <=> $1::vector)) > 0
         order by c.embedding <=> $1::vector
         limit ${RRF_K}
       ),
       vec_ranked as (
         select chunk_id, row_number() over (order by dist, chunk_id) as rnk
         from vec_nearest
       ),
       lex_terms as (
         select distinct t as term, to_tsquery('simple', t) as tq from unnest($6::text[]) as t
       ),
       lex_tf as (
         select c.id as chunk_id,
                length(c.tsv)::float8 as len,
                t.term,
                ts_rank_cd('{1,1,1,1}'::float4[], c.tsv, t.tq)::float8 as tf
         from kb_chunk c
         join kb_document d on d.id = c.document_id
         cross join lex_terms t
         where d.tombstoned = false
           and (d.source <> all($2::text[]) or d.id = any($3::text[]))
           and c.tsv @@ to_tsquery('simple', $5)
       ),
       lex_weighted as (
         select chunk_id, len, tf, count(*) over (partition by term)::float8 as holders
         from lex_tf
         where tf > 0
       ),
       lex_scored as (
         select w.chunk_id, w.len,
                sum(
                  ln(1 + (k.chunks - w.holders + 0.5) / (w.holders + 0.5))
                  * (w.tf * (${BM25_K1} + 1))
                  / (w.tf + ${BM25_K1} * (1 - ${BM25_B} + ${BM25_B}
                      * greatest(w.len, k.avg_len * ${BM25_LENGTH_FLOOR_RATIO}) / k.avg_len))
                ) as score
         from lex_weighted w
         cross join corpus k
         where k.avg_len > 0
         group by w.chunk_id, w.len
       ),
       lex_ranked as (
         select chunk_id, row_number() over (order by score desc, len desc, chunk_id) as rnk
         from lex_scored
         order by score desc, len desc, chunk_id
         limit ${RRF_K}
       ),
       fused as (
         select coalesce(v.chunk_id, l.chunk_id) as chunk_id,
                v.chunk_id is not null as on_vector,
                l.chunk_id is not null as on_lexical,
                coalesce(1.0 / (${RRF_K} + v.rnk), 0) + coalesce(1.0 / (${RRF_K} + l.rnk), 0) as rrf
         from vec_ranked v
         full outer join lex_ranked l on l.chunk_id = v.chunk_id
       )
       select c.id as chunk_id, c.document_id, c.anchor, c.ordinal, c.content,
              d.source, d.title, d.url,
              f.on_vector, f.on_lexical,
              1 - (c.embedding <=> $1::vector) as score
       from fused f
       join kb_chunk c on c.id = f.chunk_id
       join kb_document d on d.id = c.document_id
       order by f.rrf desc, length(c.content) desc, c.id
       limit $4`,
      [
        vec,
        filter.governedSources,
        filter.visibleDocIds,
        limit,
        tsquery,
        tokens,
        corpus.chunks,
        corpus.avgLen,
      ],
    )
    return res.rows.map((r) => {
      const chunk: KbChunk = {
        id: r.chunk_id,
        documentId: r.document_id,
        anchor: r.anchor,
        ordinal: r.ordinal,
        content: r.content,
        tokens: [],
        embedding: [],
      }
      const document: KbDocument = {
        id: r.document_id,
        source: r.source,
        url: r.url,
        title: r.title,
        sourceLang: 'en',
        contentHash: '',
        sourceLastModified: '',
        ingestedAt: '',
        tombstoned: false,
        chunks: [],
      }
      // The FULL OUTER JOIN already knows which side each row came from; the flags carry that out
      // before fusion flattens it away. Both false is unreachable — a row only exists in `fused`
      // because at least one leg produced it — so 'lexical' is the only remaining case.
      const foundBy = foundByOf(r.on_vector, r.on_lexical)
      return { hit: { ...toHit(chunk, document, Number(r.score)), foundBy }, text: chunk.content }
    })
  }

  // The BM25 corpus statistics, read once per (index version, visibility filter) instead of once per
  // search. It used to be a CTE inside the search statement, which meant one full scan of every
  // visible chunk PER SEARCH: `multiQuerySearch` issues up to four variants for one question, so one
  // question paid for four scans of the same unchanged corpus (the scan itself was measured at 29ms
  // over 20k chunks, and it grows with the corpus while the rest of the statement is index-driven).
  //
  // The key is complete. The statement below reads `kb_chunk.tsv`, `kb_document.tombstoned` and
  // `kb_document.source`/`id`, and every write to those goes through this store's own `upsert` or
  // `tombstone`, each of which bumps `kb_meta.version`; the filter is the rest of the key, because the
  // statistics are deliberately taken over what THIS caller may see (see searchCandidates). Keying on
  // `indexVersion` is the same trust KbSearchService already places in it for its result cache, and it
  // has the same one hole: rows changed by hand in SQL bump nothing, so an operator who edits the
  // corpus behind the store gets stale statistics until the next real write (its result cache would
  // serve stale HITS in that situation, which is strictly worse).
  //
  // Costs one cheap single-row read of `kb_meta` per search, and buys a scan. Two ordering caveats,
  // both deliberate: the statistics are read in a separate statement from the scan that uses them, so
  // a write landing between the two makes them one version old, and a write landing between the
  // version read and the statistics read files fresh numbers under the older key. Both are a smoothing
  // term for IDF and length normalisation being one ingest behind, which reorders nothing that the
  // ranking distinguishes; neither can serve a hit, a document or a permission from the wrong version,
  // because the search statement itself is never cached.
  private async corpusStats(filter: VisibilityFilter, knownVersion?: number): Promise<CorpusStats> {
    const version = knownVersion ?? (await this.indexVersion())
    // An ingest moved the index: every entry is keyed to the old version and is now unreachable, so
    // drop the generation rather than let it grind out through the cap.
    if (version !== this.corpusCachedVersion) {
      this.corpusCache.clear()
      this.corpusCachedVersion = version
    }
    // Hashed rather than used whole: `visibleDocIds` is a per-user grant list and can hold thousands
    // of ids, so the key would otherwise be as large as the thing it stands for. Both arrays are
    // hashed in their own order, so two callers with the same grants in a different order get two
    // entries and the same answer, never one caller's answer under another's key.
    const key = sha256Hex(JSON.stringify([filter.governedSources, filter.visibleDocIds]))
    const cached = this.corpusCache.get(key)
    if (cached) {
      return cached
    }
    const pending = this.pool
      .query<{ chunks: number; avg_len: number }>(
        `select count(*)::float8 as chunks,
                coalesce(avg(length(c.tsv)), 0)::float8 as avg_len
         from kb_chunk c
         join kb_document d on d.id = c.document_id
         where d.tombstoned = false
           and (d.source <> all($1::text[]) or d.id = any($2::text[]))`,
        [filter.governedSources, filter.visibleDocIds],
      )
      .then((r) => ({
        chunks: Number(r.rows[0]?.chunks ?? 0),
        avgLen: Number(r.rows[0]?.avg_len ?? 0),
      }))
    this.corpusCache.set(key, pending)
    // A rejected read must not be cached: it would turn one failed statement into a permanently
    // failing store for that filter until the next ingest.
    void pending.catch(() => {
      if (this.corpusCache.get(key) === pending) {
        this.corpusCache.delete(key)
      }
    })
    while (this.corpusCache.size > MAX_CORPUS_CACHE_ENTRIES) {
      const oldest = this.corpusCache.keys().next().value
      if (oldest === undefined) {
        break
      }
      this.corpusCache.delete(oldest)
    }
    return pending
  }

  // Read-path reconstruction: embedding/tokens are not used by get/liveDocuments consumers (browse,
  // render, translation), so they are left empty rather than round-tripped out of the DB.
  private rowToDoc(r: KbDocumentRow, chunks: KbChunkReadRow[]): KbDocument {
    return {
      id: r.id,
      source: r.source,
      url: r.url,
      title: r.title,
      sourceLang: r.source_lang,
      contentHash: r.content_hash,
      sourceLastModified: r.source_last_modified,
      ingestedAt: r.ingested_at,
      tombstoned: r.tombstoned,
      path: r.path ?? undefined,
      // Absent unless the column really carries a record, so a row written before the column existed
      // (or by a page that declares nothing) reads back exactly as it did before this change. `??`
      // covers both shapes that mean the same thing here: a `null` column and, on a database whose
      // bootstrap has not added the column yet, a row with no such field at all.
      facts: r.facts ?? undefined,
      chunks: chunks.map((c) => ({
        id: c.id,
        documentId: c.document_id,
        anchor: c.anchor,
        ordinal: c.ordinal,
        content: c.content,
        tokens: [],
        embedding: [],
      })),
    }
  }
}

// Which leg found a fused row (`searchCandidates`). Both false is unreachable, so it reads as
// 'lexical', the remaining case.
function foundByOf(onVector: boolean, onLexical: boolean): SearchLeg {
  if (onVector && onLexical) return 'both'
  if (onVector) return 'vector'
  return 'lexical'
}
