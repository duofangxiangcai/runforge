import 'dotenv/config'
import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { createKbPgPool, readKbPgConfig } from '../src/core/kb/kb-pg-pool'
import { PgVectorKbStore } from '../src/core/kb/pgvector-kb-store'
import { TeiEmbedder } from '../src/core/kb/tei-embedder'
import { tokenize } from '../src/core/kb/embedding'
import { multiQuerySearch } from '../src/core/kb/multi-query'
import { TeiReranker } from '../src/core/kb/tei-reranker'
import type { SearchHit, SearchResult } from '../src/core/kb/kb-shape'
import type { VisibilityFilter } from '../src/core/kb/kb-store'
import { loadGoldenSet } from '../src/core/kb/eval/golden-set'
import {
  calibrate,
  firstRelevantRank,
  legOfFirstRelevant,
  mean,
  recallAtK,
  reciprocalRank,
} from '../src/core/kb/eval/retrieval-metrics'
import {
  formatReport,
  type LegAttributionRow,
  type PathMetrics,
} from '../src/core/kb/eval/eval-report'

const KS = [1, 3, 5, 8]
const LIMIT = 8
// Full visibility: governedSources empty => visibleByFilter admits every doc, so governance never
// confounds the retrieval-quality measurement.
const OPEN: VisibilityFilter = { governedSources: [], visibleDocIds: [] }

async function main(): Promise<void> {
  const cfg = readKbPgConfig((k) => process.env[k])
  if (!cfg) throw new Error('KB_PG_* not set — eval needs the real pgvector deployment')
  const url = process.env.KB_EMBEDDER_URL
  if (!url) throw new Error('KB_EMBEDDER_URL not set — eval needs the real e5 embedder')

  const pool = createKbPgPool(cfg)
  const store = new PgVectorKbStore(pool, cfg.dim, process.env.KB_PG_SCHEMA ?? 'public')
  const embedder = new TeiEmbedder(url, Number(process.env.KB_EMBEDDER_TIMEOUT_MS ?? '30000'))

  // Fast path: single-query hybrid over the real store, wrapped to the (query, limit) =>
  // SearchResult signature multiQuerySearch consumes. asOf/indexVersion are unused by the eval.
  // The eval scores hits, so it drops the chunk full text the store hands back alongside them —
  // the same projection the read path makes for everything that leaves the gateway.
  const fastSearch = async (query: string, limit = LIMIT): Promise<SearchResult> => {
    const q = query.trim()
    const hits = q
      ? (
          await store.searchCandidates(
            { tokens: tokenize(q), embedding: await embedder.embed(q, 'query'), limit },
            OPEN,
            limit,
          )
        ).map((c) => c.hit)
      : []
    // `reranked: false` and not a guess: this is the FAST path by construction — it never reaches a
    // reranker, so no rerank was spent. The field reports expenditure (kb-shape.ts), which is why the
    // eval harness has to state it rather than leave it to a default that would count these runs.
    return { query: q, asOf: '', indexVersion: 0, hits, reranked: false }
  }

  // Candidate over-fetch depth for the reranked path — pull POOL from the fast hybrid, rerank, cut to
  // LIMIT (design 2026-07-20 §5). POOL is the one real quality knob.
  const POOL = Number(process.env.KB_RERANK_POOL ?? '30')

  const paths: { name: string; run: (q: string) => Promise<SearchHit[]> }[] = [
    { name: 'fast', run: async (q) => (await fastSearch(q, LIMIT)).hits },
    { name: 'agentic', run: async (q) => (await multiQuerySearch(fastSearch, q, LIMIT)).hits },
  ]

  // sub-project C: the reranked path is added only when a reranker endpoint is configured, so a plain
  // eval run (no KB_RERANKER_URL) is unchanged. Over-fetch POOL candidates, rerank, cut to LIMIT.
  const rerankUrl = process.env.KB_RERANKER_URL
  if (rerankUrl) {
    const reranker = new TeiReranker(
      rerankUrl,
      Number(process.env.KB_RERANKER_TIMEOUT_MS ?? '30000'),
    )
    paths.push({
      name: 'reranked',
      run: async (q) => reranker.rerank(q, (await fastSearch(q, POOL)).hits, LIMIT),
    })
  }

  const golden = loadGoldenSet()

  // Preflight: every relevantDocId must exist in the live corpus, else a typo silently tanks recall.
  const known = new Set((await store.liveDocuments()).map((d) => d.id))
  const missing = [
    ...new Set(golden.flatMap((c) => c.relevantDocIds).filter((id) => !known.has(id))),
  ]
  if (missing.length)
    throw new Error(`golden-set references non-existent docs:\n  ${missing.join('\n  ')}`)

  const scored = golden.filter((c) => c.category !== 'off-topic')
  const offTopic = golden.filter((c) => c.category === 'off-topic')

  // Run every path over every case; keep the hit lists for metrics + diagnostics.
  const hitsByPath = new Map<string, Map<string, SearchHit[]>>()
  const pathMetrics: PathMetrics[] = []
  for (const p of paths) {
    const byCase = new Map<string, SearchHit[]>()
    for (const c of golden) {
      byCase.set(c.id, await p.run(c.query))
      process.stderr.write('.')
    }
    hitsByPath.set(p.name, byCase)
    const recall: Record<number, number> = {}
    for (const k of KS)
      recall[k] = mean(scored.map((c) => recallAtK(byCase.get(c.id)!, c.relevantDocIds, k)))
    const mrr = mean(scored.map((c) => reciprocalRank(byCase.get(c.id)!, c.relevantDocIds)))
    pathMetrics.push({ path: p.name, recall, mrr })
  }
  process.stderr.write('\n')

  // Calibration uses the FAST-path max cosine — the exact confidence signal the tiered generator gates on.
  // A zero-norm embedding (e.g. a future embedder outage mid-eval) can produce a NaN cosine score;
  // filtering to finite scores before taking the max keeps a bad hit from NaN-poisoning calibrate()'s
  // sort/threshold math (the 2026-07-17 golden-eval run hit exactly this before the corpus was
  // repaired — see docs/handoff/2026-07-17-kb-zero-norm-embedding-repair.md).
  const fastHits = hitsByPath.get('fast')!
  const maxScore = (hits: SearchHit[]): number => {
    const finite = hits.map((h) => h.score).filter(Number.isFinite)
    return finite.length ? Math.max(...finite) : 0
  }
  const calibration = calibrate(
    scored.map((c) => maxScore(fastHits.get(c.id)!)),
    offTopic.map((c) => maxScore(fastHits.get(c.id)!)),
    Number(process.env.KB_CONFIDENCE_THRESHOLD ?? '0.8'),
  )

  // Leg attribution per path, counted on the first relevant hit so the four columns partition `scored`
  // exactly once each. The reranked path rebuilds its hit list from the fast path's, so it inherits
  // whatever attribution those hits carried.
  const legs: LegAttributionRow[] = paths.map((p) => {
    const byCase = hitsByPath.get(p.name)!
    const row: LegAttributionRow = { path: p.name, vector: 0, lexical: 0, both: 0, missed: 0 }
    for (const c of scored) {
      const leg = legOfFirstRelevant(byCase.get(c.id)!, c.relevantDocIds)
      if (leg === null) {
        row.missed++
      } else {
        row[leg]++
      }
    }
    return row
  })
  // An unattributed store would make every row all-missed, which reads as "the legs found nothing"
  // rather than "nobody said". Drop the section entirely in that case.
  const anyAttributed = legs.some((l) => l.vector + l.lexical + l.both > 0)

  const agHits = hitsByPath.get('agentic')!
  const exactTerm = golden
    .filter((c) => c.category === 'exact-term')
    .map((c) => ({
      id: c.id,
      query: c.query,
      fastRank: firstRelevantRank(fastHits.get(c.id)!, c.relevantDocIds),
      agenticRank: firstRelevantRank(agHits.get(c.id)!, c.relevantDocIds),
    }))

  const label = process.argv[2] ?? new Date().toISOString().slice(0, 10)
  const md = formatReport({
    generatedFor: label,
    ks: KS,
    paths: pathMetrics,
    calibration,
    exactTerm,
    legs: anyAttributed ? legs : undefined,
  })
  console.log('\n' + md)

  const dir = join(__dirname, '..', '..', 'docs', 'kb-eval', 'reports')
  mkdirSync(dir, { recursive: true })
  const out = join(dir, `${label}-eval.md`)
  writeFileSync(out, md + '\n')
  console.log(`\nreport written: ${out}`)

  await pool.end()
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
