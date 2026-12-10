import type { AiContributionValue } from '../core/gitlab/ai-contribution-rule'

// The "Commits with mandatory tag" KPI (#2) data path and the pure role/identity logic that turns a
// live GitLab read into what a caller may see. The mandatory tag is the `AI-Contribution` commit
// trailer the repo standard requires (git-convention.md); a commit "counts" when its message carries a
// valid trailer line — the same verdict the GitLab push rule enforces (`matchesAiContributionTrailer`).
//
// Mirrors the per-author coverage path (KPI #13): Admin sees the org aggregate (everyone combined) plus
// every author row; a normal user sees only their own row, matched by the email of the GitLab account
// behind the token they configured in /settings. No I/O here — unit-tested in isolation. The live read
// happens in `gitlab-commit-source.ts`; the token choice (.env for Admin, /settings PAT for a dev) in
// `commit-tag.service.ts`.

// One commit as read from GitLab, reduced to what the commit-trailer KPIs need.
export interface RawTagCommit {
  authorEmail: string
  authorName: string
  tagged: boolean // message carries a valid AI-Contribution trailer line (KPI #2)
  // the trailer's value, or undefined when untagged — `ai-reviewed`/`ai-auto` count toward the
  // AI-contribution rate (KPI #1); `human` is tagged-but-not-AI. (`tagged === contribution !== undefined`.)
  contribution?: AiContributionValue
}

// One author's counts over all repos in the window, keyed by commit email (lower-cased). `tagged` backs
// KPI #2 (any valid trailer); `ai` backs KPI #1 (the AI-contribution rate — `ai-reviewed`/`ai-auto`
// only). Always `ai ≤ tagged ≤ total` (a `human` trailer is tagged-but-not-AI).
export interface CommitTagAuthor {
  email: string
  name: string
  tagged: number
  ai: number
  total: number
}

export interface CommitTagSnapshot {
  asOf: string
  org: { tagged: number; ai: number; total: number }
  authors: CommitTagAuthor[]
}

// A commit counts toward the AI-contribution rate (KPI #1) when its trailer is `ai-reviewed`/`ai-auto`
// (a `human` trailer is tagged for #2 but not AI). The one copy of the rule: the org-overlay reader
// (ai-ops/ai-contribution-source.ts) imports it, so KPI #1 and #2 cannot drift apart.
export const isAi = (c: RawTagCommit) =>
  c.contribution === 'ai-reviewed' || c.contribution === 'ai-auto'

// The role-redacted view returned to a caller. `scope: 'org'` is the everyone-combined aggregate (Admin
// only) and carries the per-author breakdown; `scope: 'self'` is just the caller's own numbers and never
// exposes anyone else. `matched` is false when the viewer's email isn't in the window (nothing to show).
export type CommitTagScope = 'org' | 'self'

export interface CommitTagView {
  asOf: string
  scope: CommitTagScope
  tagged: number
  ai: number
  total: number
  pct: number | null
  authors?: CommitTagAuthor[]
  matched?: boolean
}

// Tag-rate percent, one decimal — null when nothing measurable (mirrors the KPI rate rounding).
export function tagPct(tagged: number, total: number): number | null {
  return total === 0 ? null : Math.round((tagged / total) * 1000) / 10
}

// Reduce the raw commit list into a snapshot: per-author rows (by lower-cased email) + the org total.
// Commits with no author email are still counted toward the org total (they can't be attributed to a
// person, so they never inflate an individual's row) — honest about the denominator.
export function buildSnapshot(commits: RawTagCommit[], asOf: string): CommitTagSnapshot {
  const byEmail = new Map<string, CommitTagAuthor>()
  let orgTagged = 0
  let orgAi = 0
  for (const c of commits) {
    const ai = isAi(c)
    if (c.tagged) orgTagged++
    if (ai) orgAi++
    const key = c.authorEmail.trim().toLowerCase()
    if (!key) continue
    const row = byEmail.get(key) ?? {
      email: key,
      name: c.authorName || key,
      tagged: 0,
      ai: 0,
      total: 0,
    }
    if (!row.name && c.authorName) row.name = c.authorName
    row.total++
    if (c.tagged) row.tagged++
    if (ai) row.ai++
    byEmail.set(key, row)
  }
  return {
    asOf,
    org: { tagged: orgTagged, ai: orgAi, total: commits.length },
    authors: [...byEmail.values()],
  }
}

// The single gate: Admin → org aggregate + all rows; anyone else → only their own row (by email).
export function commitTagView(
  snap: CommitTagSnapshot,
  isAdmin: boolean,
  email: string | null,
): CommitTagView {
  if (isAdmin) {
    return {
      asOf: snap.asOf,
      scope: 'org',
      tagged: snap.org.tagged,
      ai: snap.org.ai,
      total: snap.org.total,
      pct: tagPct(snap.org.tagged, snap.org.total),
      authors: snap.authors,
    }
  }
  const key = email?.toLowerCase() ?? null
  const mine = key ? snap.authors.find((a) => a.email.toLowerCase() === key) : undefined
  const tagged = mine?.tagged ?? 0
  const ai = mine?.ai ?? 0
  const total = mine?.total ?? 0
  return {
    asOf: snap.asOf,
    scope: 'self',
    tagged,
    ai,
    total,
    pct: tagPct(tagged, total),
    matched: !!mine,
  }
}
