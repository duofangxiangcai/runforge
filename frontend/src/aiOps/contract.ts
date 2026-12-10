// The KPI cards' contract (commit tag, AI contribution, coverage, MR cycle time). These types mirror
// the backend `ai-ops/*` controllers (`commit-tag`, `author-coverage`, `mr-cycle-time`).

export type Rag = 'green' | 'amber' | 'red' | 'na'

// Who a role-redacted view covers: the whole group (Admin) or the caller alone. Shared by the
// coverage, commit-trailer and MR cycle-time views; each names its own alias.
export type ViewScope = 'org' | 'self'
export type CoverageScope = ViewScope

export interface CoverageAuthor {
  email: string
  name: string
  covered: number
  total: number
}

export interface CoverageView {
  asOf: string
  scope: CoverageScope
  covered: number
  total: number
  pct: number | null
  authors?: CoverageAuthor[]
  matched?: boolean
}

// ---- Commit-trailer KPIs (live + role-redacted; mirrors backend `commit-tag.ts`) ----------------
// One live read powers two per-author KPIs: #2 "commits with mandatory tag" (`tagged`) and #1
// "AI-contribution rate" (`ai`, the ai-reviewed/ai-auto subset). The BFF redacts by role: Admin →
// `scope: 'org'` with an `authors` array (everyone's rows); a normal user → `scope: 'self'`, no
// `authors`, and `matched: false` when their GitLab email had no commits in the window (or they haven't
// set a /settings token). The read is live; a 503 means the GitLab source isn't configured server-side
// (the store surfaces a "not configured" state, reusing CoverageNotReady).

export interface CommitTagAuthor {
  email: string
  name: string
  tagged: number // valid AI-Contribution trailer (KPI #2)
  ai: number // ai-reviewed/ai-auto only (KPI #1 AI-contribution rate); ai ≤ tagged ≤ total
  total: number
}

export interface CommitTagView {
  asOf: string
  scope: ViewScope
  tagged: number
  ai: number
  total: number
  pct: number | null
  authors?: CommitTagAuthor[]
  matched?: boolean
}

// ---- MR cycle-time DE↔CN (KPI #8; live + role-redacted; mirrors backend `mr-cycle-time.ts`) ------
// A live **average** merge-time (created→merged days over the trailing window, all merged MRs — no
// relay filter). The BFF redacts by role: Admin → `scope: 'org'` (the whole-group average); a normal
// user → `scope: 'self'` with their own assigned-MR average, and `matched: false` when they have none
// (or no /settings token). A 503 means the GitLab source isn't configured server-side.
export interface MrCycleTimeView {
  asOf: string
  scope: ViewScope
  avgDays: number | null
  count: number
  target: number | null
  rag: Rag
  matched?: boolean
}

// Raised by the provider when the BFF returns HTTP 503 — no snapshot has been collected yet. The store
// distinguishes this from a transport/auth failure so the card can show a "not collected yet" state.
export class CoverageNotReadyError extends Error {
  constructor(message = 'coverage not collected yet') {
    super(message)
    this.name = 'CoverageNotReadyError'
  }
}

// The retrieval contract. Read-only — the dashboard shows status, never mutates or escalates, with the
// one exception of the Admin-only `refreshCoverage()` recompute (the BFF 403s non-admins).
// The retrieval contract. Read-only, with the one exception of the Admin-only `refreshCoverage()`
// recompute (the BFF 403s non-admins).
export interface AiOpsService {
  // Per-author test coverage. `getCoverage` is role-redacted by the BFF; `refreshCoverage` is
  // Admin-only and returns the fresh snapshot.
  getCoverage(): Promise<CoverageView>
  refreshCoverage(): Promise<CoverageView>
  // "Commits with mandatory tag" (KPI #2). Live + role-redacted by the BFF.
  getCommitTag(): Promise<CommitTagView>
  // "MR cycle-time DE↔CN" (KPI #8). Live + role-redacted by the BFF.
  getMrCycleTime(): Promise<MrCycleTimeView>
}
