import type { MrAiReview } from '../core/gitlab/ai-review-label'

// The MR wire contract the /api/mr BFF serves — identical in shape to the frontend `MrService`
// contract (frontend/src/mr/contract.ts). GitLab is the system of record; this is a read projection
// plus the one bounded `mr.comment` write.
export type MrState = 'open' | 'draft' | 'merged' | 'closed'
export type CiStatus = 'passed' | 'failed' | 'running' | 'none'
// The MR's AI review state (core/gitlab/ai-review-label.ts): `ai-review-done` = the AI reviewer ran,
// never a human review; `human` / `ai-auto` are authorship labels; `none` = no AI review yet.
export type { MrAiReview }

export interface MrSummary {
  iid: string
  project: string
  title: string
  author: string
  state: MrState
  ci: CiStatus
  aiReview: MrAiReview
  sensitive: boolean
  webUrl: string
}

export interface MrChangedFile {
  path: string
  additions: number
  deletions: number
}

export interface MrComment {
  author: string
  source: 'user' | 'ai-review'
  body: string
  at: string
  escalated?: boolean
}

export interface MrDetail extends MrSummary {
  description: string
  sourceBranch: string
  targetBranch: string
  changedFiles: MrChangedFile[]
  comments: MrComment[]
}

export interface MrListResult {
  configured: boolean
  items: MrSummary[]
}
