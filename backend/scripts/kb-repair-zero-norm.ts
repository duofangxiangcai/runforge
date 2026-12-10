import 'dotenv/config'
import { createKbPgPool, readKbPgConfig } from '../src/core/kb/kb-pg-pool'
import { searchPathSql } from '../src/core/db/schema-guard'
import { PgVectorKbStore } from '../src/core/kb/pgvector-kb-store'
import { TeiEmbedder } from '../src/core/kb/tei-embedder'
import { CachingEmbedder } from '../src/core/kb/caching-embedder'
import { KbIngestor } from '../src/core/kb/kb-ingestor'
import { buildKbReaders } from '../src/core/kb/kb-source-readers'

// Repair for the corpus bug found by sub-project D (handoff 2026-07-17): 944/3279 chunks had
// zero-norm embeddings. Root cause turned out NOT to be transient tunnel/TEI flakiness (the handoff's
// working hypothesis) but a deterministic chunking bug — `chunkByHeading` never bounded chunk size, so
// any heading section over TEI's 512-token hard limit 413s on every single embed and gets a
// permanently zero fallback vector. Confirmed 2026-07-17: every sampled broken chunk (shortest to
// longest) 413'd, none were a transient failure. Fixed in chunking.ts (`boundChunkSize`, wired into
// KbIngestor.buildDocument) — this script re-runs ingestion for just the affected documents so they
// pick up the fix.
//
// A plain re-ingest would NOT do this on its own: PgVectorKbStore.upsert() skips a document whose
// content_hash is unchanged, and the source markdown here never changed — only the chunking logic did.
// So this script first invalidates content_hash for the affected documents (forcing upsert's
// unchanged-check to miss), then runs the normal KbIngestor.ingestAll() pipeline, which rebuilds only
// those documents (delete+reinsert all their chunks with the new bounded chunking + fresh embeddings)
// while every unaffected document is still skip-unchanged (fast, untouched).

async function main(): Promise<void> {
  const cfg = readKbPgConfig((k) => process.env[k])
  if (!cfg) throw new Error('KB_PG_* not set — repair needs the real pgvector deployment')
  const url = process.env.KB_EMBEDDER_URL
  if (!url) throw new Error('KB_EMBEDDER_URL not set — repair needs the real e5 embedder')

  const pool = createKbPgPool(cfg)
  const schema = process.env.KB_PG_SCHEMA ?? 'public'
  await pool.query(searchPathSql(schema, 'KB_PG_SCHEMA'))

  const before = await pool.query<{ count: string }>(
    `select count(*) from kb_chunk c join kb_document d on d.id = c.document_id
     where d.tombstoned = false and (c.embedding <#> c.embedding) = 0`,
  )
  console.log(`zero-norm chunks before repair: ${before.rows[0].count}`)

  const affected = await pool.query<{ id: string }>(
    `select distinct d.id
     from kb_chunk c join kb_document d on d.id = c.document_id
     where d.tombstoned = false and (c.embedding <#> c.embedding) = 0`,
  )
  console.log(`affected documents: ${affected.rows.length}`)
  if (affected.rows.length === 0) {
    console.log('nothing to repair')
    await pool.end()
    return
  }

  // Force upsert() past its skip-unchanged check for exactly these documents; everything else in the
  // corpus keeps its real hash and stays skipped (fast, untouched) during the full pull below.
  await pool.query(
    `update kb_document set content_hash = 'zero-norm-repair-2026-07-17' where id = any($1::text[])`,
    [affected.rows.map((r) => r.id)],
  )

  const store = new PgVectorKbStore(pool, cfg.dim, schema)
  const timeoutMs = Number(process.env.KB_EMBEDDER_TIMEOUT_MS ?? '30000')
  const real = new TeiEmbedder(url, timeoutMs)
  const cacheFile = process.env.KB_EMBEDDER_CACHE_FILE
  const embedder = cacheFile ? new CachingEmbedder(real, cacheFile) : real
  const readers = buildKbReaders((k) => process.env[k])

  const ingestor = new KbIngestor(store, readers, embedder)
  const report = await ingestor.ingestAll()
  console.log('ingest report:', report)

  const after = await pool.query<{ count: string }>(
    `select count(*) from kb_chunk c join kb_document d on d.id = c.document_id
     where d.tombstoned = false and (c.embedding <#> c.embedding) = 0`,
  )
  console.log(`zero-norm chunks after repair: ${after.rows[0].count}`)

  const stillBroken = await pool.query<{ id: string; source: string }>(
    `select distinct d.id, d.source
     from kb_chunk c join kb_document d on d.id = c.document_id
     where d.tombstoned = false and (c.embedding <#> c.embedding) = 0`,
  )
  if (stillBroken.rows.length) {
    console.error(`documents still containing zero-norm chunks (${stillBroken.rows.length}):`)
    for (const r of stillBroken.rows) console.error(`  ${r.source}: ${r.id}`)
  }

  await pool.end()
  if (stillBroken.rows.length) process.exit(1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
