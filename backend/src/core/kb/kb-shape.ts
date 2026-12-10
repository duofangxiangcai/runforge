import type { PageFacts } from './front-matter'

// The knowledge-index domain model (DESIGN-0014-C §Data model). One local Postgres + pgvector store
// holds documents pulled from the four systems of record; this file is the *index shape* every
// consumer codes against — never a raw source payload. The store is the mock realisation of
// pgvector (in-memory here); the `mock|real` seam is the SourceReader port, not this shape.

// The builtin systems of record (REQ-0014 §KB). `gitlab` is a repository's markdown files and `wiki`
// is a GitLab wiki: two source ids for one platform, because a wiki is its own document tree with
// its own page identity (`wiki-page-path.ts`) and the write gate addresses only its pages
// (`write/write-corpus.ts`). One id for both would have the gate's corpus read repository files as
// wiki pages.
export type BuiltinKbSource = 'gitlab' | 'wiki' | 'confluence' | 'erpnext'
// Relaxed (design 2026-07-15 §6) so a registered plugin-KB contributes its own source id without
// re-listing the union everywhere. `& {}` keeps the builtin literals in editor autocomplete.
export type KbSource = BuiltinKbSource | (string & {})

// Trilingual title so either side reads a hit natively (REQ-0014 Story 2). The relay contract re-exports this type.
export interface TrilingualTitle {
  de: string
  en: string
  zh: string
}

// One string standing for a title in all three languages: a title copied from the source, not a
// translation.
export function sameTitle(text: string): TrilingualTitle {
  return { de: text, en: text, zh: text }
}

// A raw document as the SourceReader pulls it from a system of record — canonical-ish Markdown plus
// the metadata ingestion needs to dedupe (content) and order ("as of"). The pipeline normalizes,
// chunks, embeds and upserts this; a real source client returns the same shape behind the seam.
export interface SourceDocument {
  id: string // source-stable id, e.g. 'confluence:billing/sepa-mandate'
  source: KbSource
  url: string
  title: TrilingualTitle
  sourceLang: 'de' | 'en' | 'zh'
  markdown: string
  sourceLastModified: string // ISO; the source's own last-modified
  // Folder segments mirroring the source's own structure (repo directories, helpdesk category, …),
  // leaf excluded — e.g. ['specification', 'coding-style']. Empty/absent = lives at the source root.
  // The browse tree (`buildTree`) nests documents under these; it does not affect search or citation.
  path?: string[]
}

// A tombstone instruction — the source reports a document was deleted. Ingestion tombstones it rather
// than leaving it chunkless mid-update (REQ-0014 NFR); search never returns a tombstoned document.
export interface SourceTombstone {
  id: string
  source: KbSource
  deleted: true
}

export type SourceChange = SourceDocument | SourceTombstone

export function isTombstone(change: SourceChange): change is SourceTombstone {
  return (change as SourceTombstone).deleted === true
}

// username -> visible doc ids for one source's current round (KB permission control, spec
// 2026-07-07-kb-permissions-phase2-3). Both KbVisibilityService and every SourceReader's `Pull.acl()`
// share this one definition — do not redeclare it elsewhere.
export type SourceGrants = Map<string, Set<string>>

// One chunk of an ingested document — the unit of retrieval and citation. `anchor` is the stable
// heading path (e.g. 'Export#Nightly run') so a citation survives re-ingestion as long as the
// heading does. `embedding` is the local model's vector; `tokens` back the lexical (tsvector) leg.
export interface KbChunk {
  id: string // `${documentId}#${ordinal}`
  documentId: string
  anchor: string
  ordinal: number
  content: string // normalized markdown slice
  tokens: string[] // lexical leg (the tsvector analogue)
  embedding: number[] // vector leg (pgvector analogue)
}

// An ingested document: source metadata + its chunk set + the dedupe/freshness keys. `tombstoned`
// documents keep their row (so a re-create can resurrect cleanly) but contribute no search hits.
export interface KbDocument {
  id: string
  source: KbSource
  url: string
  title: TrilingualTitle
  sourceLang: 'de' | 'en' | 'zh'
  contentHash: string // skip-unchanged key (DESIGN-0014-C §Ingestion)
  sourceLastModified: string
  ingestedAt: string // when this index version was written
  tombstoned: boolean
  chunks: KbChunk[]
  path?: string[] // folder segments from the source (see SourceDocument.path); drives the browse tree
  // What the page says about itself in its YAML front matter (WP-39.6, D8), parsed once on ingest by
  // `parseFrontMatter`. Read by UC-KNOW-6 (the copy state a copied page must declare,
  // know-knowledge-and-context-architecture.md:144-147, and the origin a correction is sent to),
  // UC-KNOW-22 (the code paths every write path to L2, L3 and L5 owes, `:646-648`) and UC-KNOW-31
  // (the origin an import records, `:882`).
  //
  // IT IS ALSO WHAT THE READ PATH CARRIES OUT, since the stripping below means nobody can get the
  // record back from a stored body: `toContractDoc` projects this field onto `ContractKbDocument`
  // and the documentation agent reads it there (`kb-read.ts`, `docs/agent/pages.ts`). Before that,
  // two of its decisions parsed the stored body for a block the ingest had already removed, so the
  // ask-back of `UC-DOCAG-3` could not fire for any corpus and every code analysis read every
  // configured repository.
  //
  // OPTIONAL, and absent by default: a page carrying no front matter is exactly as valid as it is
  // today (plan task S2). Absent means "the page declares nothing", never "the record could not be
  // read": that distinction is a finding about a page, and the checks make it on the page they hold
  // rather than on this index.
  //
  // What the parse does to a page is wider than these three keys, and it is worth knowing before a
  // new tree is ingested. `buildDocument` strips the WHOLE front-matter block of EVERY source out of
  // the chunks, so a block carrying `id`, `title`, `refs` or `tags` leaves the chunks and the lexical
  // index with them, while only the three keys above survive here. That is deliberate: a block put
  // back into the chunks would answer queries as prose, and an unreadable one would do it with
  // whatever it happens to contain. Measured on 2026-09-09 rather than assumed: of the 189 markdown
  // files `docs/README.md` §12 declares ingested, 143 open with such a block and none of them
  // declares any of the three keys, and the plugin knowledge base has none in its ingested roots. So
  // no page in the trees ingested TODAY loses anything a search finds by another route, and that is a
  // measurement of those trees rather than a guarantee about the next one.
  facts?: PageFacts
}

// A search citation — enough for the REQ-0006 KB assistant to render and to click through to the
// system of record (the freshness escape hatch).
export interface Citation {
  source: KbSource
  documentId: string
  anchor: string
  url: string
}

// Which retrieval leg surfaced a hit. Hybrid search fuses the vector and lexical legs into one ranked
// list, after which a hit's origin is unrecoverable — a low-cosine hit could be a lexical-only match or
// a genuinely weak vector match, and the two call for opposite fixes. Diagnostic only: nothing ranks or
// filters on it, so a store that cannot distinguish its legs may leave `foundBy` unset.
export type SearchLeg = 'vector' | 'lexical' | 'both'

// One merged, scored hit. `citation` is a flattened string form for the existing gateway contract;
// the structured `via` carries the same provenance.
export interface SearchHit {
  title: string
  source: KbSource
  score: number
  citation: string // e.g. 'confluence://billing/sepa-mandate#export'
  snippet: string
  via: Citation
  foundBy?: SearchLeg
  // The original length of this chunk's body (counted after normalizing to a single line, on the
  // same scale as snippet). The snippet has been truncated, and the model is entitled to know how
  // much was cut off before it decides whether to expand it via kb.read — the counterpart of
  // knowledge-rag's content_length.
  contentLength?: number
  // The hash of THIS CHUNK's body, so a later fetch can name what it is coming back for (WP-39.7).
  //
  // The chunk and not the document: a page-level hash would expire every citation on the page the
  // moment any line of it changed, and citations would then have very short lives. What matters is
  // whether the text being cited still says what it said, which is the chunk. `anchor` already
  // survives re-ingestion as long as the heading does; this is the other half — whether the words
  // under that heading moved.
  revision?: string
}

// The degradation reasons, **ordered from highest to lowest priority** — the order of this array is
// the contract, not a display order. The rationale for each rung is written in the DegradedReason
// comment in `kb-search.service.ts` (that is where you can see how each signal is observed). Every
// place that wants to "pick one reason" must pick it according to this array; nobody may write their
// own if-chain — two priority lists will drift apart sooner or later, and the drift is silent.
export const DEGRADED_REASONS = [
  'embedder-unavailable',
  'index-empty',
  'grants-unavailable',
  'reranker-unavailable',
  // The search was **never performed / never observed** at all — distinct from the four above,
  // which all name a fault in a search that DID run (see the ranked comment on DegradedReason in
  // `kb-search.service.ts` for how each of those four is observed). When an unattended harness
  // cannot tell "the spec does not say so" from "the spec could not be read", it goes on changing
  // code with the confidence of having looked it up (design 2026-08-04 §6.1) — the same failure
  // the field itself exists to prevent, one layer out: here it is not the KB that could not be
  // trusted, it is the fact of the search that could not be told from its absence. Sits last
  // because the four above can only ever be observed FROM a search that ran, so they can never
  // co-occur with this one in practice; last is also where an unranked reason would land, and
  // this one is the least *actionable* of the five — there is nothing in the KB service for an
  // operator to go fix. First real producer: `unobservedSearch` in
  // `harness/station2/orchestrate/run-module.ts`.
  'not-observed',
] as const

export type DegradedReason = (typeof DEGRADED_REASONS)[number]

// The unified-search result: merged cited chunks + an "as of" (eventual-consistency contract) and the
// index version that produced them (the result-cache key, DESIGN-0014-C §Hybrid search step 3).
export interface SearchResult {
  query: string
  asOf: string // max(ingestedAt) across the live index
  indexVersion: number
  hits: SearchHit[]
  // Whether this search actually spent a rerank call. UC-HARN-11's attempt budget charges on this
  // and nothing else: a cache hit and a search with no reranker configured both ran nothing, and an
  // entry in the ledger for a call that cost nothing makes the total mean less rather than more.
  //
  // True on both failure paths as well — a rejected answer and a network failure both spent the
  // call. What it reports is expenditure, not success.
  reranked: boolean
  // The reason why this search is **not trustworthy**. Absent = the result is trustworthy.
  //
  // When an unattended harness cannot tell "the spec does not say so" from "the spec could not be
  // read", it goes on changing code with the confidence of "I looked it up" (design 2026-08-04
  // §6.1, the most severe failure mode of this design). So a degradation has to be stated
  // explicitly, instead of returning empty hits and letting the caller believe the knowledge base
  // really has nothing on the topic.
  //
  // There is only one reason; with multiple faults at once, take the earliest one in the order of
  // DEGRADED_REASONS.
  degraded?: { reason: DegradedReason }
}

// Merges **one** degraded out of several searches: if any single one is untrustworthy, the merged
// result is untrustworthy; when several reasons occur at the same time, take the earliest one in
// DEGRADED_REASONS.
//
// Why "any single one" and not "all" or "the first one": the absence of `degraded` means "this
// result is trustworthy", and the result of one fan-out is the **union** of all sub-searches — as
// soon as one leg cannot be read, whatever is missing from the union can no longer be told apart as
// "not written down" or "not read". Reporting only when "all of them are degraded" would let a
// result with 1 of 4 legs broken claim to be trustworthy, which is exactly that failure mode from
// §6.1.
// The only hard constraint in the implementation: **an unrecognized reason must never be dropped
// either**. The original formulation was
// `DEGRADED_REASONS.find(r => live.has(r))` — a reason that is not in the array simply returns
// `undefined`, and `undefined` is defined in this task as "this result is trustworthy". That is to
// say: a degradation we cannot name would be treated as "nothing wrong at all". Today all inputs
// come from the enum, so it cannot be triggered; but "today's callers are all well-behaved" is
// exactly the kind of argument that has already been falsified several times in this project, and
// the failure direction is **under-reporting rather than over-reporting**, which is precisely that
// failure mode from §6.1 itself.
// So sort by DEGRADED_REASONS and put the unrecognized ones last (they will never displace a reason
// we can explain), but they still beat "no caveat". The twin implementation on the frontend,
// `worseReason` in `frontend/src/kb/degraded.ts`, follows the same rule.
export function worstDegraded(
  parts: readonly (SearchResult['degraded'] | undefined)[],
): SearchResult['degraded'] | undefined {
  let worst: DegradedReason | undefined
  for (const part of parts) {
    if (part === undefined) {
      continue
    }
    if (worst === undefined || rankDegraded(part.reason) < rankDegraded(worst)) {
      worst = part.reason
    }
  }
  return worst !== undefined ? { reason: worst } : undefined
}

// Only a strict less-than replaces, so on a tie (several unrecognized ones) the one that **occurs
// first** is kept — the result corresponds one-to-one with the argument order and does not depend
// on the iteration order of a Set or an object.
export function rankDegraded(reason: DegradedReason): number {
  const i = (DEGRADED_REASONS as readonly string[]).indexOf(reason)
  return i < 0 ? DEGRADED_REASONS.length : i
}
