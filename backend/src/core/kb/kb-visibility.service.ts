import type { KbSource, SourceGrants } from './kb-shape'

// Per-user KB access control (spec 2026-07-07-kb-permissions-phase2-3 §3/§4). The source system is the
// system of record for ACLs; this service only mirrors the last-computed grant set and answers a pure
// membership question. No network/DB call on the query path — `isVisible` is a Map/Set lookup.
//
// A source not in `governedSources` is open to everyone (mock corpus, Confluence demo sources
// that have no real ACL concept). A governed source with no grants applied yet fails CLOSED — this is
// deliberate: right after a restart, before the first refresh completes, a governed document must not
// be assumed visible (spec §9 accepts "grant window ≤ refresh interval" as a matching trade-off already
// made for revocation). Note: this is a simplification of the design doc's §7 "compute once for an
// unknown user" mechanism — because grants are always replaced wholesale from a fresh full ACL listing
// (never diffed), a user who's genuinely never appeared in any source's grants is indistinguishable from
// one merely not yet refreshed, and both safely default to "no access yet" at zero extra cost (a Map
// lookup, not a computation) rather than needing a distinct just-in-time code path.
export class KbVisibilityService {
  private readonly perSource = new Map<KbSource, SourceGrants>()
  private readonly governed: readonly KbSource[]
  // Bumped by every grant change (`applyGrants`, `restore`). The search cache keys on it, so a revoked
  // grant can never be answered from an entry computed under the old grants.
  private generation = 0

  constructor(governedSources: readonly KbSource[] = []) {
    this.governed = governedSources
  }

  // Replace this source's entire grant set. Readers always report their FULL current membership (not a
  // diff), so replacing (not merging) is correct — a user dropped from every project must disappear.
  applyGrants(source: KbSource, grants: SourceGrants): void {
    this.perSource.set(source, grants)
    this.generation++
  }

  grantGeneration(): number {
    return this.generation
  }

  isVisible(username: string, doc: { id: string; source: KbSource }): boolean {
    if (!this.governed.includes(doc.source)) {
      return true
    }
    return this.perSource.get(doc.source)?.get(username)?.has(doc.id) ?? false
  }

  // The currently governed sources — the KbStore.search visibility filter's `governedSources` input.
  governedSources(): KbSource[] {
    return [...this.governed]
  }

  // Whether a grant snapshot has EVER been applied for this source (by `applyGrants` or `restore`).
  //
  // This is the ONE fact that separates the two things `isVisible` returning false cannot tell apart,
  // and the split matters enough that it gets its own accessor (design 2026-08-04 §6.1):
  //   - snapshot ABSENT  → the fail-closed window described at the top of this file. Nobody's grants
  //     have been computed for this source yet, so every document in it is being hidden from every
  //     user by a default, not by an ACL. A search over it is DEGRADED — its emptiness is an outage.
  //   - snapshot PRESENT but not listing this user → the source's own ACL was consulted and said no.
  //     That is an honest DENIAL, and reporting it as degraded would train the caller to ignore the
  //     field (the same argument that keeps `index-empty` off `hits.length === 0`).
  // Presence, not size: a source where genuinely nobody is granted anything still has a snapshot, and
  // that snapshot is an answer.
  hasGrantsFor(source: KbSource): boolean {
    return this.perSource.has(source)
  }

  // Every doc id this user is granted, across all governed sources — the filter's `visibleDocIds`
  // input. A non-governed source needs no entry here (visibleByFilter opens it unconditionally).
  visibleDocIdsFor(username: string): string[] {
    const out: string[] = []
    for (const source of this.governed) {
      const ids = this.perSource.get(source)?.get(username)
      if (ids) {
        out.push(...ids)
      }
    }
    return out
  }

  // Flatten to (username, docId) rows for Postgres persistence (KbUserVisibilityStore write-through).
  snapshot(source: KbSource): { username: string; docId: string }[] {
    const grants = this.perSource.get(source)
    if (!grants) {
      return []
    }
    const rows: { username: string; docId: string }[] = []
    for (const [username, docIds] of grants) {
      for (const docId of docIds) {
        rows.push({ username, docId })
      }
    }
    return rows
  }

  // Boot hydration: seed a source's grants from persisted rows without touching the remote ACL. Kept
  // separate from applyGrants so callers (KbModule bootstrap vs. KbIngestor refresh) read as distinct
  // intents even though the underlying effect (replace this source's grant map) is the same.
  restore(source: KbSource, rows: { username: string; docId: string }[]): void {
    const grants: SourceGrants = new Map()
    for (const { username, docId } of rows) {
      const set = grants.get(username) ?? new Set<string>()
      set.add(docId)
      grants.set(username, set)
    }
    this.perSource.set(source, grants)
    this.generation++
  }
}
