// The per-author coverage snapshot (produced by `ops/coverage-kpi/coverage_batch.py`) and the pure
// role/identity logic that turns it into what a caller may see. Admin sees the org aggregate (everyone
// combined) plus every author row; a normal user sees only their own row, matched by the email of the
// GitLab account behind the token they configured in /settings. No I/O here — unit-tested in isolation.

// One author's covered/total over all repos, keyed by commit email (lower-cased by the batch).
export interface CoverageAuthor {
  email: string
  name: string
  covered: number
  total: number
}

export interface CoverageSnapshot {
  asOf: string
  org: { covered: number; total: number }
  authors: CoverageAuthor[]
  repos: { path: string; covered: number; total: number }[]
}

// The role-redacted view returned to a caller. `scope: 'org'` is the everyone-combined aggregate (Admin
// only) and carries the per-author breakdown; `scope: 'self'` is just the caller's own numbers and never
// exposes anyone else. `matched` is false when the viewer's email isn't in the snapshot (nothing to show).
export interface CoverageView {
  asOf: string
  scope: 'org' | 'self'
  covered: number
  total: number
  pct: number | null
  authors?: CoverageAuthor[]
  matched?: boolean
}

// Coverage percent, one decimal — null when nothing measurable (mirrors the KPI rate rounding).
export function pct(covered: number, total: number): number | null {
  return total === 0 ? null : Math.round((covered / total) * 1000) / 10
}

// The single gate: Admin → org aggregate + all rows; anyone else → only their own row (by email).
export function coverageView(
  snap: CoverageSnapshot,
  isAdmin: boolean,
  email: string | null,
): CoverageView {
  if (isAdmin) {
    return {
      asOf: snap.asOf,
      scope: 'org',
      covered: snap.org.covered,
      total: snap.org.total,
      pct: pct(snap.org.covered, snap.org.total),
      authors: snap.authors,
    }
  }
  const key = email?.toLowerCase() ?? null
  const mine = key ? snap.authors.find((a) => a.email.toLowerCase() === key) : undefined
  const covered = mine?.covered ?? 0
  const total = mine?.total ?? 0
  return {
    asOf: snap.asOf,
    scope: 'self',
    covered,
    total,
    pct: pct(covered, total),
    matched: !!mine,
  }
}

// Latest-snapshot custody port. Two bindings: in-memory (tests/demo) and the Postgres store.
export abstract class CoverageSnapshotStore {
  abstract latest(): Promise<CoverageSnapshot | null>
  abstract save(snapshot: CoverageSnapshot): Promise<void>
}

/** @public test-support: imported by coverage.controller.spec.ts, coverage.service.spec.ts */
export class InMemoryCoverageSnapshotStore extends CoverageSnapshotStore {
  private snap: CoverageSnapshot | null = null

  async latest(): Promise<CoverageSnapshot | null> {
    return this.snap
  }

  async save(snapshot: CoverageSnapshot): Promise<void> {
    this.snap = snapshot
  }
}
