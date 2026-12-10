import { Logger } from '@nestjs/common'
import { boundChunkSize, chunkByHeading, contentHash, normalizeMarkdown } from './chunking'
import { Embedder, MockEmbedder, tokenize } from './embedding'
import { parseFrontMatter, type PageFacts } from './front-matter'
import type { UpsertOutcome } from './kb-index'
import type { KbStore } from './kb-store'
import type { KbChunk, KbDocument, KbSource, SourceChange, SourceDocument } from './kb-shape'
import { isTombstone } from './kb-shape'
import type { SourceReader } from './source-reader'

// The writer (DESIGN-0014-C §apps/kb-ingestor) — a separate runtime shape from the read-serving
// gateway, off the read path. It drives the pipeline end-to-end: pull changes from the SourceReader
// seam → normalize → chunk by heading → embed each chunk with the **ingestion** embedder → upsert
// transactionally (skip-unchanged) or tombstone. Returns an `IngestionReport` so a caller/observer
// (REQ-0021) can see what the refresh did. The clock is injected so `ingestedAt` is deterministic in
// tests (no baked-in `Date.now()`).

// One reader's `full` pull that the wipe guard refused (see `refusesFullWipe`). Structured, and
// `IngestionReport.refusals` is REQUIRED rather than optional: a refusal that a caller can miss by not
// reading an absent field is the same silence this guard exists to break, and a required field makes
// every construction site declare it (an optional one is satisfied by omission — design 2026-08-04
// §6.1, and the exact way the `degraded` bug survived `tsc`).
export interface WipeRefusal {
  sources: KbSource[] // the reader's own tombstone scope
  liveDocuments: number // how many live documents the refused pull would have tombstoned
  // How many documents the refused listing had already persisted and this refusal rolled back (see
  // `rollBack`). Reported rather than folded into `IngestionReport.tombstoned`: those are not
  // deletions the upstream asked for, they are this pull's own writes being undone, and a refusal
  // that showed up as `tombstoned: 3` would read to an operator as "three documents were deleted".
  rolledBack: number
  // Documents the refused listing EXPLICITLY marked deleted (`deleted: true`) and that were therefore
  // already tombstoned by the streaming loop when the refusal fired. These are **not** undone — see
  // the note on `FullPullWipeRefusedError` — so they are one of the two ways a refused pull does change
  // the corpus, and they are reported rather than left to be inferred from the message text. Normally 0:
  // all five production readers pull `mode: 'full'` and none of them emits `deleted: true`.
  explicitlyTombstoned: number
  // The other way. A change whose `source` lies OUTSIDE the reader's own `sources()` is applied by the
  // streaming loop like any other; if it hit a document we already had, that is an in-place `updated`,
  // and unlike a creation it is neither rolled back nor un-counted — `rollBack` can only re-tombstone
  // rows this pull brought into existence, and `KbStore` carries no previous version to restore. So the
  // refusal reports it, for the same reason `explicitlyTombstoned` exists: the asymmetry (creations
  // undone AND counted, updates neither) is exactly what let the ERROR line say "the corpus is exactly
  // as it was" three lines above a summary reading `0 created, 1 updated`. Normally 0: every production
  // reader emits only its own `sources()` — which is the "no caller passes that today" defence this
  // same guard rejected for the explicit-tombstone case, so it is not accepted here either.
  outOfScopeUpdates: number
}

export interface IngestionReport {
  created: number
  updated: number
  skipped: number
  tombstoned: number
  indexVersion: number
  refusals: WipeRefusal[]
  // Documents built this refresh whose embeddings came back dead and which were therefore NOT written
  // (see `hasDeadEmbedding`). Its own counter and REQUIRED for the same reason `refusals` is: folding
  // it into `skipped` would tell an operator "unchanged" about a document the corpus does not have the
  // current version of, and an optional field is satisfied by omission.
  embedDeferred: number
}

// Thrown by `ingestReader`, caught by `ingestAll` — never leaves the ingestor. It exists as its own
// type so the generic per-reader catch cannot swallow a refusal into the same `logger.warn` as a
// GitLab timeout: an outage means "we could not read", a refusal means "we read something that would
// have destroyed the corpus", and those are not the same event.
export class FullPullWipeRefusedError extends Error {
  constructor(
    readonly sources: KbSource[],
    readonly liveDocuments: number,
    readonly rolledBack: number,
    // See `WipeRefusal.explicitlyTombstoned` / `.outOfScopeUpdates`. Separate arguments rather than
    // folded into the text because the numbers are what an operator acts on and the report carries them
    // too. NO DEFAULTS: a default re-opens, one level below the interface, the very shape the required
    // field was made required to close — a future throw site that omits the argument would silently
    // report 0 and the message would silently claim nothing was deleted.
    readonly explicitlyTombstoned: number,
    readonly outOfScopeUpdates: number,
  ) {
    super(
      `Refused a full pull for KB source '${sources.join(',')}': the listing renewed NONE of the ` +
        `${liveDocuments} live document(s) it owns, so applying it would tombstone the entire ` +
        `source. This is what a mis-set branch/space/project, a revoked permission or a 200-with-` +
        `an-empty-page during an upstream incident looks like. No document was tombstoned by the ` +
        `derived sweep, the ${rolledBack} document(s) this listing had already written were rolled ` +
        `back, and the reader's fingerprints were NOT committed, so the SAME bad listing is refused ` +
        `again on the next cycle instead of being mistaken for documents we already had. ` +
        refusalResidueClause({ explicitlyTombstoned, outOfScopeUpdates }) +
        ` If the source really is meant to be emptied, name it in KB_ALLOW_FULL_WIPE_SOURCES.`,
    )
    this.name = 'FullPullWipeRefusedError'
  }
}

// Everything a refusal did NOT undo, said out loud rather than papered over by a blanket "the corpus is
// exactly as it was before the pull" — which is what this sentence used to claim unconditionally, and
// which is false the moment a listing carries an explicit `deleted: true` for a document we already had,
// or an out-of-scope change that lands on one.
//
// Neither is undone because neither CAN be, not because undoing them would be wrong: on a listing we
// have just declared untrustworthy its deletions and its rewrites are exactly as suspect as its
// absences. But `KbStore` has no un-tombstone and no history, and its read side is lossy —
// `liveDocuments()` returns documents with **no chunks at all**, and even `get()` returns chunks with
// `tokens: []` and `embedding: []` in `PgVectorKbStore` — so a pre-loop snapshot cannot restore a
// document. Re-`upsert`ing one from such a snapshot would put a live, browsable, **unsearchable** row
// back into the index (and pgvector would reject a zero-length `vector(dim)` outright): a silent
// corruption strictly worse than the honest sentence below. A real rollback needs a new port operation,
// which is a larger change than this round and one that cannot be verified against pgvector from here.
// So: report them, and name the recovery.
//
// EXPORTED because kb.module.ts's RefreshQueue prints the same fact in its own operator line and the two
// must not be able to disagree: an ERROR saying "Nothing was changed" three lines above a summary
// reading `0 created, 1 updated` is precisely the contradiction this branch keeps re-finding. One
// predicate, one wording, both branches of it pinned at both call sites.
export function refusalResidueClause(residue: {
  explicitlyTombstoned: number
  outOfScopeUpdates: number
}): string {
  const facts: string[] = []
  if (residue.explicitlyTombstoned > 0) {
    facts.push(
      `${residue.explicitlyTombstoned} document(s) that this same listing explicitly marked deleted ` +
        `were tombstoned before the refusal fired and were NOT restored (a tombstone cannot be undone ` +
        `through the KbStore port; they come back on their own once the source is fixed and re-lists ` +
        `them)`,
    )
  }
  if (residue.outOfScopeUpdates > 0) {
    facts.push(
      `${residue.outOfScopeUpdates} document(s) whose source lies OUTSIDE this reader's own sources() ` +
        `were updated in place by this same listing and were NOT rolled back (an in-place update has ` +
        `no previous version to restore through the KbStore port)`,
    )
  }
  if (facts.length === 0) {
    return 'The corpus is exactly as it was before the pull.'
  }
  return `WARNING: ${facts.join('. Also, ')}. Everything else is exactly as it was before the pull.`
}

// Is this freshly built document's vector leg dead?
//
// The decision reads the PRODUCED VECTORS, not `Embedder.lastEmbedDegraded()`. That seam is optional
// on the port (an embedder can implement none) and its semantics are set-on-return, so on a
// multi-chunk document it reports whichever of the concurrent embeds finished last — the race the
// ledger already records. A vector is either usable or it is not, and that is a property of the data.
//
// An all-zero vector is unambiguous: `TeiEmbedder`'s failure path fills exactly that (any network
// error, timeout, non-2xx, or a length mismatch), and a real embedding of real text is never all
// zeros. An empty array counts too — that is the shape that would silently sum to NaN inside
// `cosineSimilarity`'s dot product rather than to 0.
//
// ANY dead chunk condemns the document: a partly dead document retrieves for some of its headings and
// not others, which is worse to debug than one that is simply absent, and the caller cannot tell.
export function hasDeadEmbedding(doc: KbDocument): boolean {
  // `every` is true for an empty array, so the empty embedding is covered by the same test.
  return doc.chunks.some((c) => c.embedding.every((x) => x === 0))
}

export type Clock = () => string // ISO timestamp

export class KbIngestor {
  private readonly now: Clock
  // Asked at the start of each run: the list follows the integration settings (KB_SOURCE_READERS).
  private readonly readers: () => SourceReader[]
  private readonly logger = new Logger(KbIngestor.name)
  private readonly allowFullWipe: Set<KbSource>

  constructor(
    private readonly store: KbStore,
    readers: SourceReader | SourceReader[] | (() => SourceReader[]),
    private readonly embedder: Embedder = new MockEmbedder(),
    now?: Clock,
    // Fired once per applied tombstone (translation-cache hygiene, spec kb-ai-translation §2).
    private readonly onTombstone?: (id: string) => void,
    // The wipe guard's override (human ruling 2026-08-04), by source id — wired from
    // KB_ALLOW_FULL_WIPE_SOURCES in kb.module.ts. Deliberately awkward: it lives outside the code, it
    // names the exact source rather than switching the guard off globally, it only applies to a reader
    // ALL of whose sources are listed (so allowing 'gitlab' cannot authorise wiping a multi-source
    // reader's other sources), and it announces itself in the log at construction AND at every wipe it
    // permits — a leftover entry is meant to be impossible to miss, not merely recorded.
    allowFullWipeSources: readonly KbSource[] = [],
  ) {
    this.now = now ?? (() => new Date().toISOString())
    if (typeof readers === 'function') {
      this.readers = readers
    } else {
      const list = Array.isArray(readers) ? readers : [readers]
      this.readers = () => list
    }
    this.allowFullWipe = new Set(allowFullWipeSources)
    if (this.allowFullWipe.size > 0) {
      this.logger.warn(
        `KB_ALLOW_FULL_WIPE_SOURCES is set for [${[...this.allowFullWipe].join(',')}] — a full pull ` +
          `may tombstone 100% of those sources' documents without being refused. Unset it once the ` +
          `intended emptying has run.`,
      )
    }
  }

  // Apply all readers' pulls. Streaming: documents are built and upserted one at a time (O(1-doc)
  // memory) with an event-loop yield between them so a refresh never starves live search in the same
  // process (spec §7.1/§7.2). The content-hash skip means re-delivered unchanged documents are
  // no-ops, so this is safe to run repeatedly.
  async ingestAll(): Promise<IngestionReport> {
    const report: IngestionReport = {
      created: 0,
      updated: 0,
      skipped: 0,
      tombstoned: 0,
      indexVersion: await this.store.indexVersion(),
      refusals: [],
      embedDeferred: 0,
    }
    for (const reader of this.readers()) {
      try {
        await this.ingestReader(reader, report)
      } catch (err) {
        if (err instanceof FullPullWipeRefusedError) {
          // Reported and skipped, NOT aborting the run. Three reasons, in order of weight:
          //   1. A refusal is a diagnosis about ONE upstream (its listing does not match what we
          //      hold). Letting it stop the loop would take a healthy GitLab refresh down because a
          //      Confluence space id is wrong — the exact cross-source coupling per-reader isolation
          //      was built to prevent (spec §7).
          //   2. Nothing this reader applied survived (`rollBack`) and `pull.commit()` never ran, so
          //      skipping is a clean no-op: the corpus keeps serving and the next pull re-examines the
          //      same listing from the same pre-pull state. Aborting would additionally strand the
          //      readers that had not run yet, and *those* would be silent — no entry anywhere.
          //   3. It is only safe to skip because it is not silent, which is the whole difference from
          //      the generic catch below: an ERROR (not a warn), and a structured entry in the report
          //      that the refresh-status endpoint and the RefreshQueue's last report both carry.
          report.refusals.push({
            sources: err.sources,
            liveDocuments: err.liveDocuments,
            rolledBack: err.rolledBack,
            explicitlyTombstoned: err.explicitlyTombstoned,
            outOfScopeUpdates: err.outOfScopeUpdates,
          })
          this.logger.error(err.message)
          continue
        }
        // One source being unreachable (e.g. a GitLab outage) must not abort the others or take the
        // app down (spec §7: a failed pull serves the last good index). Log and move on; the next
        // scheduled refresh retries. Isolated per reader so a shared index never cross-fails.
        this.logger.warn(
          `KB source '${reader.sources().join(',')}' failed — skipped this pull: ${String(err)}`,
        )
      }
    }
    report.indexVersion = await this.store.indexVersion()
    if (report.embedDeferred > 0) {
      // One summary line rather than one per document: an outage defers everything it touches, and a
      // per-document ERROR storm is how the signal gets lost in the noise it created. The per-document
      // detail is at debug level in `apply`.
      this.logger.error(
        `KB ingest: ${report.embedDeferred} document(s) NOT written because the embedder returned dead ` +
          `vectors. The corpus still serves its previous version of each; the next refresh re-embeds ` +
          `them automatically once the embedder is healthy. Check the embedder (KB_EMBEDDER_URL) — ` +
          `TeiEmbedder degrades to a zero vector instead of throwing, so nothing else will fail loudly.`,
      )
    }
    return report
  }

  // One reader's pull applied independently: streaming upsert, then — for a `full` pull only —
  // tombstone the reader's own live sources that the listing did not contain. Scoping to this
  // reader's `sources()` is what lets multiple readers share one index without cross-tombstoning.
  private async ingestReader(reader: SourceReader, report: IngestionReport): Promise<void> {
    const pull = await reader.pull()
    if (pull.mode === 'unchanged') {
      return
    }
    const seen = new Set<string>()
    // Ids this pull brought into existence. Only needed to tell "the listing renewed a document we
    // already had" from "the listing added a brand-new one" in the wipe guard below — a distinction a
    // post-upsert snapshot of the index alone cannot make.
    const created = new Set<string>()
    // `report` is shared across readers, so this reader's own explicit-tombstone / out-of-scope-update
    // counts are the deltas it adds — read here rather than threaded through `apply`/`applyTombstone`
    // as return values, which would have to be plumbed through both and ignored by every other caller.
    const tombstonedBefore = report.tombstoned
    const updatedBefore = report.updated
    const deferredBefore = report.embedDeferred
    const writtenBefore = report.created + report.updated
    try {
      for await (const change of pull.changes) {
        if ((await this.apply(change, report)) === 'created') {
          created.add(change.id)
        }
        seen.add(change.id)
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
    } finally {
      // The pull's upserts left the index version alone (see `apply`); bump once for the batch so the
      // search cache is cleared once, not once per document.
      if (report.created + report.updated > writtenBefore) {
        await this.store.bumpIndexVersion?.()
      }
    }
    if (pull.mode === 'full') {
      // A full listing is authoritative: live index docs of this reader's sources that the listing
      // did not contain were deleted at the source. Derived against the index (not reader memory)
      // so it survives restarts and index persistence (spec §7.5).
      //
      // Documents the pull `retains` are out of scope altogether: they belong to a part of the source
      // the reader could not list this time, so the listing is no evidence about them either way.
      // Leaving them out of `inScope` (rather than only out of `doomed`) keeps the wipe guard measuring
      // the listed part against itself; counted in, they would make an empty listing of the listed
      // part look like a partial one and let it be wiped.
      const scope = new Set(reader.sources())
      const retains = pull.retains?.bind(pull) ?? (() => false)
      const inScope = (await this.store.liveDocuments()).filter(
        (d) => scope.has(d.source) && !retains(d.id),
      )
      const doomed = inScope.filter((d) => !seen.has(d.id))
      if (this.refusesFullWipe(reader, inScope, created, doomed)) {
        const rolledBack = await this.rollBack(created)
        // The counters have to be undone as well as the rows, or the refusal contradicts its own
        // summary: the RefreshQueue logs `ERROR … Nothing was changed` and then, one line later,
        // `KB ingest: 3 created …`, and the same `created: 3` reaches GET /api/kb/refresh/status.
        // Subtracting `rolledBack` (not `created.size`) is what makes it exact rather than merely
        // tidy: a rollback whose `tombstone` came back 'absent'/'already-tombstoned' left that row
        // live, and it must keep being counted as created because it really is still there.
        //
        // `updated`/`skipped` are deliberately NOT touched. A refusal implies every pre-existing live
        // in-scope document was left alone (see `rollBack`'s set argument), so an in-scope update or
        // skip cannot coexist with a refusal at all; the only way either is non-zero here is a change
        // whose `source` lies outside this reader's `sources()`, and that write really did persist —
        // zeroing it would be a fresh lie in the opposite direction. Which is exactly why the number is
        // now CARRIED OUT of here (`outOfScopeUpdates`) instead of being reasoned about and then denied:
        // this block argued that the write persists and the message three lines down said the corpus was
        // untouched. A `skipped` needs no such confession — a skip writes nothing.
        report.created -= rolledBack
        throw new FullPullWipeRefusedError(
          reader.sources(),
          doomed.length,
          rolledBack,
          report.tombstoned - tombstonedBefore,
          report.updated - updatedBefore,
        )
      }
      for (const doc of doomed) {
        await this.applyTombstone(doc.id, report)
      }
    }
    // Committing is a claim that this listing has been applied, and a deferred document is precisely
    // the case where it has not: `apply` leaves it unwritten so the next refresh rebuilds it, but the
    // readers short-circuit an unchanged listing to `unchanged` (head SHA, wiki digest, page version),
    // so a committed fingerprint makes that next refresh a no-op and the document stays missing until
    // somebody edits it upstream. Withholding the commit is the whole repair mechanism the deferral
    // relies on; it costs one re-listing of an unchanged source per refresh while the embedder is down.
    if (report.embedDeferred > deferredBefore) {
      this.logger.warn(
        `KB source '${reader.sources().join(',')}': fingerprints NOT committed because ` +
          `${report.embedDeferred - deferredBefore} document(s) were deferred — the next refresh ` +
          're-lists this source in full so they are rebuilt once the embedder answers again.',
      )
      return
    }
    pull.commit()
  }

  // Undo the documents THIS pull wrote, before the refusal leaves `ingestReader`. Without it the guard
  // only postpones the wipe by one refresh cycle: the bad listing's rows stay live, so on the next
  // cycle they are no longer `created` (that Set is per-pull) but pre-existing AND renewed, the
  // predicate stops matching, and the sweep tombstones the real corpus with no error anywhere — the
  // failure mode this guard exists to prevent, reached via the guard itself. And the cycle is not far
  // off: `KB_REFRESH_INTERVAL_MINUTES` is 60 by default, the RefreshQueue cooldown is 60 s, and an
  // operator who *sees* the ERROR and presses Refresh triggers the wipe himself — as does a restart.
  //
  // Rolling back the created set is exactly the right undo, because a refusal implies nothing else was
  // touched: `created ∩ seen = created` and `doomed = inScope \ seen`, so `doomed ⊆ preExisting`, and
  // the predicate's `doomed.length === preExisting.length` forces those two sets to be equal — i.e.
  // every pre-existing live document in scope was left alone (unseen, un-updated, un-skipped). The
  // only in-scope writes were creations, and an id resurrected from a tombstone also counts as
  // `created`, so re-tombstoning it restores that state too.
  //
  // `tombstone` rather than a delete: `KbStore` has no delete, and a tombstone is what these rows
  // deserve anyway — they came from a listing we have just declared untrustworthy, they are otherwise
  // left live and searchable (round 1's `index-empty` backstop cannot see them: the corpus is not
  // empty, it is *wrong*), and a later good pull re-upserts them cleanly (`upsert` on a tombstoned row
  // is a 'created', in both the in-memory and the pgvector store). `onTombstone` fires because the
  // streaming loop yields to the event loop between documents, so a concurrent read really could have
  // seen — and cached a translation of — one of these rows.
  //
  // The undo costs an index version per row on top of the write it undoes, so a permanently-refusing
  // source churns `indexVersion` by 2×N every cycle and that is `KbSearchService`'s result-cache key —
  // i.e. a source with a mis-set branch keeps the search cache cold until someone fixes it. Accepted,
  // and NOT to be "fixed" by restoring the version: a version that goes backwards is reused for
  // different content, so the cache would serve entries keyed on a version whose corpus has since
  // changed — stale hits instead of a cold cache. Monotonicity is pinned by a test for that reason.
  //
  // Yields to the event loop between rows for the same reason the streaming loop above does: a refused
  // wrong-branch listing can carry thousands of documents (that is what a mis-set branch looks like),
  // and every one of them is a store write here. Without the yield the whole undo runs in one turn and
  // live search stalls behind it — the exact starvation the ingest loop takes care to avoid, on the
  // path taken precisely when something is already wrong.
  private async rollBack(created: ReadonlySet<string>): Promise<number> {
    let rolledBack = 0
    for (const id of created) {
      if ((await this.store.tombstone(id, this.now())) === 'tombstoned') {
        rolledBack++
        this.onTombstone?.(id)
      }
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    return rolledBack
  }

  // The wipe guard (human ruling 2026-08-04). "Authoritative" is an assumption about the upstream, and
  // when it is wrong it is wrong catastrophically: an empty-but-successful listing tombstones every
  // document the reader owns, bumps the index version, and reports it as an ordinary refresh.
  //
  // Predicate — refuse iff the pull would tombstone something AND renewed nothing it already had:
  //   doomed.length > 0  &&  doomed.length === (live docs in scope that this pull did not create)
  // i.e. not one pre-existing live document of this reader appeared in the listing.
  //
  // Why not "the listing was empty": a mis-set branch/space/project usually returns a listing that is
  // full — of somebody else's documents, under different ids. Those land as `created`, so measuring
  // the doom against the pre-existing set (rather than against the post-pull index) is what stops one
  // freshly created document from laundering the destruction of a hundred, the same "any bad leg
  // counts" reasoning as `worstDegraded`.
  //
  // Why `doomed.length > 0` rather than a separate emptiness test: it is exactly the clause that lets
  // a reader's FIRST ingest through (nothing live yet ⇒ nothing doomed) and that keeps an honest
  // no-deletions pull silent. It also means an explicit all-deletions listing is NOT refused: those
  // ids are in `seen`, so the guard never sees them — a source affirmatively saying "delete these" is
  // a statement, while the sweep infers deletion from absence, and only the inference can be an
  // artefact of a broken upstream.
  // A refusal is also REVERSIBLE and therefore STABLE: `ingestReader` rolls back what the bad listing
  // wrote (see `rollBack`), so the pre-pull live set is restored and the next cycle re-derives exactly
  // this same decision instead of quietly reclassifying the bad listing as "documents we already had".
  private refusesFullWipe(
    reader: SourceReader,
    inScope: readonly KbDocument[],
    created: ReadonlySet<string>,
    doomed: readonly KbDocument[],
  ): boolean {
    const preExisting = inScope.filter((d) => !created.has(d.id))
    if (doomed.length === 0 || doomed.length !== preExisting.length) {
      return false
    }
    // `doomed.length > 0` already implies `inScope` is non-empty, which implies some doc's source is in
    // `scope`, which implies `reader.sources()` is non-empty — so no emptiness check here: an
    // unreachable clause is one a mutation can delete for free, and this file's job is to be pinned.
    const sources = reader.sources()
    if (sources.every((s) => this.allowFullWipe.has(s))) {
      this.logger.warn(
        `FULL WIPE ALLOWED for KB source '${sources.join(',')}': tombstoning all ${doomed.length} ` +
          `live document(s) because KB_ALLOW_FULL_WIPE_SOURCES names it. The guard did not fail — it ` +
          `was overridden.`,
      )
      return false
    }
    return true
  }

  private async apply(
    change: SourceChange,
    report: IngestionReport,
  ): Promise<UpsertOutcome | undefined> {
    if (isTombstone(change)) {
      await this.applyTombstone(change.id, report)
      return undefined
    }
    const doc = await this.buildDocument(this.withoutNul(change))
    if (hasDeadEmbedding(doc)) {
      report.embedDeferred++
      this.logger.debug(
        `KB ingest: deferred '${doc.id}' (${doc.source}) — at least one chunk embedded to a zero vector`,
      )
      // Deliberately NOT written, and this is the whole fix. Writing it would (a) create a document
      // that retrieves lexically only while search reports the result as fully trustworthy, since
      // `degraded` is a query-time concept, (b) get WELDED IN by `contentHash`: the content has not
      // changed, so every later refresh answers `skipped` and never re-embeds it, and (c) for a
      // document that already had good vectors, REPLACE them with zeros. Not writing avoids all three
      // and needs no repair mechanism: the stored hash still differs from the source, so the next
      // refresh rebuilds this document as an ordinary change.
      //
      // `undefined` (the same as a tombstone returns) keeps it out of `created`, so the full-pull wipe
      // guard treats it as neither new nor missing — it was in the listing, so it is in `seen` and will
      // not be tombstoned.
      return undefined
    }
    const outcome = await this.store.upsert(doc, { bumpVersion: !this.store.bumpIndexVersion })
    bump(report, outcome)
    return outcome
  }

  // Postgres `text` refuses U+0000 (`invalid byte sequence for encoding "UTF8": 0x00`), and that one
  // refused upsert used to throw out of the streaming loop, so the per-reader catch in `ingestAll`
  // dropped the WHOLE pull: measured on 2026-10-08, three markdown files on ai-workbench `develop`
  // with a stray NUL byte kept the entire `gitlab` source from updating. The byte costs the byte now,
  // not the source.
  //
  // Sanitized rather than skipped, for two reasons. The rest of the document is ordinary prose that
  // should stay searchable. And a skipped document would be missing from the pull's `seen` set, so a
  // full pull's derived sweep would tombstone the version we already hold. U+FFFD, the replacement
  // character, rather than nothing: the anomaly stays visible in `kb.read` instead of silently
  // joining two words. Deterministic, so an unchanged document hashes the same on the next pull and
  // skips as usual.
  //
  // Here rather than in a reader: the refusal is a property of the store, and every reader feeds it.
  private withoutNul(doc: SourceDocument): SourceDocument {
    const fields = [
      doc.markdown,
      doc.url,
      doc.title.de,
      doc.title.en,
      doc.title.zh,
      ...(doc.path ?? []),
    ]
    const count = fields.reduce((n, field) => n + countNul(field), 0)
    if (count === 0) {
      return doc
    }
    this.logger.warn(
      `KB ingest: '${doc.id}' (${doc.url}) contains ${count} NUL byte(s), which the store cannot ` +
        `hold. Each was replaced with U+FFFD and the document was ingested; fix the file at its ` +
        `source to get rid of this line.`,
    )
    return {
      ...doc,
      markdown: replaceNul(doc.markdown),
      url: replaceNul(doc.url),
      title: {
        de: replaceNul(doc.title.de),
        en: replaceNul(doc.title.en),
        zh: replaceNul(doc.title.zh),
      },
      ...(doc.path === undefined ? {} : { path: doc.path.map(replaceNul) }),
    }
  }

  private async applyTombstone(id: string, report: IngestionReport): Promise<void> {
    if ((await this.store.tombstone(id, this.now())) === 'tombstoned') {
      report.tombstoned++
      this.onTombstone?.(id)
    }
  }

  // Pure-ish build: normalize → hash (skip key) → chunk → embed. Exposed so the chunk/embed shaping is
  // unit-testable without going through the index.
  async buildDocument(doc: SourceDocument): Promise<KbDocument> {
    // The page is parsed ONCE (WP-39.6, D8) and its two halves are then used differently. The plan
    // (task S2) sketched this parse as living in `chunking.ts`; it belongs here instead, because
    // `chunkByHeading` chunks whatever text it is handed and one parse in the ingestor is what keeps
    // the hash and the chunks reading the same page.
    const parsed = parseFrontMatter(doc.markdown)
    const normalized = normalizeMarkdown(doc.markdown)
    const hash = contentHash(skipKey(normalized, doc.sourceLang))
    // The chunks, in contrast, are built from the BODY. The record is metadata about the page, not
    // prose in it: chunked, the copy state and the origin become searchable text, the YAML block
    // becomes a citable chunk, and `kb.read` renders it as part of the page.
    const rawChunks = boundChunkSize(
      chunkByHeading(parsed.body),
      titleLine(doc).length + EMBED_PASSAGE_PREFIX_OVERHEAD_CHARS,
    )
    const chunks: KbChunk[] = await mapWithConcurrency(
      rawChunks,
      EMBED_CONCURRENCY,
      async (raw) => ({
        id: `${doc.id}#${raw.ordinal}`,
        documentId: doc.id,
        anchor: raw.anchor,
        ordinal: raw.ordinal,
        content: raw.content,
        // Lexical leg also carries the title tokens so a title-only term still retrieves the document.
        tokens: tokenize(`${doc.title.de} ${doc.title.en} ${doc.title.zh} ${raw.content}`),
        embedding: await this.embedder.embed(`${titleLine(doc)} ${raw.content}`, 'passage'),
      }),
    )
    return {
      id: doc.id,
      source: doc.source,
      url: doc.url,
      title: doc.title,
      sourceLang: doc.sourceLang,
      contentHash: hash,
      sourceLastModified: doc.sourceLastModified,
      ingestedAt: this.now(),
      tombstoned: false,
      chunks,
      path: doc.path,
      facts: declaredFacts(parsed.facts),
    }
  }
}

// What the stores compare to answer "do we already hold the current version of this document"
// (`KbIndex.upsert`, `PgVectorKbStore.upsert`: an upsert whose hash matches the stored live row is a
// no-op that does not even bump `indexVersion`). Three things go into it and nothing else.
//
// THE WHOLE MARKDOWN, front matter included, and that is required rather than left over. Consider a
// page whose ONLY change is its front matter, an owner adding the code-path record that every write
// path to L2, L3 and L5 owes (know-knowledge-and-context-architecture.md:646-648). Hashed over the
// body alone it hashes identically, the upsert answers 'skipped', and the record never reaches the
// store. Nor would a later refresh repair it: the body stays identical for ever, so that skip is
// permanent.
//
// THE LANGUAGE the reader decided this document is in, for exactly the same reason one step further
// out. `sourceLang` is not decoration on the row: `kb-read.ts` serves the body under that key and
// marks that language `authoritative`, so a row saying `en` for a page the reader now calls `de` is
// NOT the current version of the document, however unchanged its text. Leaving it out is what made
// the developer's ruling 4 of 2026-09-17 reach only new documents: the 273 GitLab pages this
// deployment had already indexed under the hardcoded `'en'` kept it, because detection changed the
// language and nothing else, the hash therefore matched, and the correction never reached a row.
// 252 of those pages are German.
//
// AND THE CHUNK FORMAT, because a stored document is its chunks and the key is what decides whether
// they are rewritten. The chunks changed shape for L-0074 (a chunk keeps its heading line, a split
// piece keeps its separator, `chunking.ts`), and `joinChunks` rebuilds a page exactly only from the
// new shape. Without the marker every unchanged document would keep its old chunks for ever, and the
// pages rebuilt from them would keep the false findings the change exists to remove. The one-time
// cost is the one described below for the language, paid once more; bump the version whenever the
// chunks change shape again. Format 3 (L-0157): anchors are unique by slug within a document, so a
// repeated heading is no longer unreachable behind its first twin; the rewrite is the backfill.
//
// AND NOTHING ELSE, deliberately. The title, the url, the browse path and `sourceLastModified` also
// ride on the stored document and a change in any of them is still skipped, exactly as before. Every
// field added here is a field whose smallest edit rewrites and re-versions a document, and
// `indexVersion` is `KbSearchService`'s result-cache key, so the price of a wider key is a colder
// cache for a corpus that has not meaningfully changed. Only the language buys back a field the read
// contract is actively WRONG about; the others are a separate defect and not this one.
//
// THE ONE-TIME COST, said out loud because it is real: the key's SHAPE changed, so on the first
// refresh after this ships every document hashes differently and is written once, whatever its
// language. That is the repair rather than a side effect of it, and it is the only thing that gets a
// detected language onto rows that already exist. It costs one store write and one index version per
// document, a cold search-result cache for that cycle, and the cached AI translations, which
// `TranslationService` keys on this same hash: a translation made from a document whose source
// language was recorded wrongly is precisely one that should not be kept. Afterwards the value is
// stable again and an unchanged document skips as it always did.
function skipKey(normalized: string, sourceLang: string): string {
  // NUL rather than a newline or a space: `KbIngestor.withoutNul` replaces every NUL of a document
  // before it gets here, so no page can spell out the marker itself and collide with another page's
  // key. Written as an escape: a raw NUL in the source makes grep and other tools read the file as
  // binary. The string is the same one, so no key changes.
  return `${normalized}\u0000lang:${sourceLang}\u0000chunks:${CHUNK_FORMAT}`
}

// The version of the chunk shape `chunking.ts` writes; see the paragraph above `skipKey`.
const CHUNK_FORMAT = 3

function titleLine(doc: SourceDocument): string {
  return `${doc.title.de} ${doc.title.en} ${doc.title.zh}`
}

// The facts, or nothing at all when the page declared none of them. `parseFrontMatter` assigns a key
// only for a field it could actually READ, so an object with no keys is a page that answered none of
// the three questions, and `KbDocument.facts` is documented as absent in exactly that case: a stored
// `{}` would read to a consumer as a page that answered them all with nothing. Counted rather than
// listed field by field, so a fourth fact added to `PageFacts` is carried without an edit here.
function declaredFacts(facts: PageFacts): PageFacts | undefined {
  return Object.keys(facts).length > 0 ? facts : undefined
}

// The literal chars the embed call adds on top of titleLine + content that boundChunkSize's
// reserveChars must also budget for: TeiEmbedder's "passage: " instruction prefix (9 chars) plus the
// space this method joins titleLine and content with (1 char). Without this, boundChunkSize's budget
// silently permits MAX_CHUNK_INPUT_CHARS + 10 real input chars.
const EMBED_PASSAGE_PREFIX_OVERHEAD_CHARS = 'passage: '.length + 1

// An unbounded Promise.all over one document's chunks fires that many simultaneous embed requests —
// harmless for a handful of chunks, but boundChunkSize can split a single oversized section into
// hundreds of pieces, and that many concurrent requests through a single SSH-tunneled TEI endpoint
// overwhelms it and manufactures fresh zero-vector fallbacks purely from concurrency, not any real
// outage (found during the 2026-07-17 zero-norm repair — see chunking.ts's MAX_CHUNK_INPUT_CHARS
// comment). A small fixed worker pool keeps ingestion correct no matter how many pieces one document's
// chunking produces.
const EMBED_CONCURRENCY = 4

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      results[i] = await fn(items[i])
    }
  })
  await Promise.all(workers)
  return results
}

// See `KbIngestor.withoutNul`.
const NUL = '\u0000'
const REPLACEMENT_CHARACTER = '\uFFFD'

function countNul(text: string): number {
  return text.split(NUL).length - 1
}

function replaceNul(text: string): string {
  return text.replaceAll(NUL, REPLACEMENT_CHARACTER)
}

function bump(report: IngestionReport, outcome: UpsertOutcome): void {
  if (outcome === 'created') {
    report.created++
  } else if (outcome === 'updated') {
    report.updated++
  } else {
    report.skipped++
  }
}
