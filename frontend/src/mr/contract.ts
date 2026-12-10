// The MR contract every front-end consumer codes against (DESIGN-0004). GitLab is the system of record
// — this is **not** a bespoke MR store. The demo binds an in-session **mock provider**; the real path
// binds a **fetch provider** to the federated GitLab connector behind a governed BFF. Same interface,
// swap by config. The page reads MRs + their governance state and performs the one bounded mutation
// (comment); approve/merge stay GitLab-native (an out-link), per the bounded-write ceiling.

// GitLab MR state, projected to what the page renders.
export type MrState = 'open' | 'draft' | 'merged' | 'closed'
export const MR_STATES: MrState[] = ['open', 'draft', 'merged', 'closed']

// CI pipeline status for the MR head.
export type CiStatus = 'passed' | 'failed' | 'running' | 'none'

// The MR's AI review state (single source of truth, read from GitLab labels by the BFF). `none` = no
// AI review yet, the gap KPI #4 drives to 0. `ai-review-done` says an AI reviewed the MR and nothing
// about a person; it is deliberately not the commit trailer value `ai-reviewed` (the developer reviewed
// the code). `human` and `ai-auto` are authorship labels: human-written, or AI-written and unreviewed.
export type AiReviewState = 'human' | 'ai-review-done' | 'ai-auto' | 'none'
export const AI_REVIEW_STATES: AiReviewState[] = ['human', 'ai-review-done', 'ai-auto', 'none']

// A row in the list — the governance state at a glance (DESIGN-0004 §MR list).
export interface MrSummary {
  iid: string
  project: string
  title: string
  author: string
  state: MrState
  ci: CiStatus
  aiReview: AiReviewState
  // A sensitive change (schema/auth/payment/PII) is badged and never shown as `ai-auto`.
  sensitive: boolean
  webUrl: string
}

// One changed file in the diff summary (no line-level threads in v1).
export interface MrChangedFile {
  path: string
  additions: number
  deletions: number
}

// A comment on the MR — a human note or the worker's AI review (`source: 'ai-review'`), visibly
// distinct (REQ-0016). The AI review is read behind the `mock | real` seam (mock review ↔ the worker's
// posted note) — the panel does not change when the source swaps.
export interface MrComment {
  author: string
  source: 'user' | 'ai-review'
  body: string
  at: string
  // present on an ai-review comment: whether it escalated (sensitive) vs cleanly reviewed
  escalated?: boolean
}

// The full detail (DESIGN-0004 §MR detail). Description + changed files + diff summary + the AI review
// + human comments.
export interface MrDetail extends MrSummary {
  description: string
  sourceBranch: string
  targetBranch: string
  changedFiles: MrChangedFile[]
  comments: MrComment[]
}

// List filters (DESIGN-0004 §filters: status, CI, AI-Contribution, author, project; search).
export interface MrFilters {
  query?: string
  state?: MrState
  ci?: CiStatus
  aiReview?: AiReviewState
  author?: string
  project?: string
}

export interface CommentInput {
  iid: string
  project: string
  author: string
  body: string
}

// The list result — an envelope so the page can tell "no MRs" (configured, empty) from "no GitLab
// token" (not configured) and show the "configure in Settings" hint for the latter.
export interface MrListResult {
  configured: boolean
  items: MrSummary[]
}

// The one retrieval + bounded-write contract. `comment` is the only mutation from the page (the
// governed `gitlab.mr.comment`); approve/merge are GitLab-native and not represented here.
export interface MrService {
  list(filters?: MrFilters): Promise<MrListResult>
  get(project: string, iid: string): Promise<MrDetail>
  comment(input: CommentInput): Promise<MrDetail>
}
