import { aiReviewFromLabels } from '../core/gitlab/ai-review-label'
import type { CiStatus, MrComment, MrDetail, MrState, MrSummary } from './mr-contract'

// GitLab v4 JSON slices the BFF reads. Kept narrow — only the fields the page projects.
export interface GitLabMrJson {
  iid: number
  project_id: number
  title: string
  author: { username: string }
  state: string
  draft?: boolean
  work_in_progress?: boolean
  web_url: string
  description?: string
  source_branch?: string
  target_branch?: string
  labels?: string[]
  references: { full: string }
  head_pipeline?: { status?: string } | null
}
export interface GitLabChange {
  new_path: string
  diff: string
}
export interface GitLabNote {
  body: string
  author: { username: string }
  created_at: string
  system?: boolean
}

// The username the AI-review worker posts under (see real-gitlab.map.ts). A note from it is `ai-review`.
const AI_REVIEW_AUTHOR = 'airebot'

export function mapState(mr: GitLabMrJson): MrState {
  if (mr.draft || mr.work_in_progress) return 'draft'
  if (mr.state === 'opened') return 'open'
  if (mr.state === 'merged') return 'merged'
  return 'closed'
}

export function mapCi(mr: GitLabMrJson): CiStatus {
  switch (mr.head_pipeline?.status) {
    case 'success':
      return 'passed'
    case 'failed':
      return 'failed'
    case 'running':
    case 'pending':
    case 'created':
      return 'running'
    default:
      return 'none'
  }
}

// `sensitive` is not a native GitLab field — projected from a `sensitive` label (documented default
// false when absent). The worker computes sensitivity from the diff; the page only badges it.
function isSensitive(labels: string[]): boolean {
  return labels.includes('sensitive')
}

export function countDiff(diff: string): { additions: number; deletions: number } {
  let additions = 0
  let deletions = 0
  for (const line of diff.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) additions++
    else if (line.startsWith('-') && !line.startsWith('---')) deletions++
  }
  return { additions, deletions }
}

function project(mr: GitLabMrJson): string {
  return mr.references.full.split('!')[0]
}

export function mapSummary(mr: GitLabMrJson): MrSummary {
  const labels = mr.labels ?? []
  return {
    iid: String(mr.iid),
    project: project(mr),
    title: mr.title,
    author: mr.author.username,
    state: mapState(mr),
    ci: mapCi(mr),
    aiReview: aiReviewFromLabels(labels),
    sensitive: isSensitive(labels),
    webUrl: mr.web_url,
  }
}

export function mapComment(note: GitLabNote): MrComment {
  const source = note.author.username === AI_REVIEW_AUTHOR ? 'ai-review' : 'user'
  const comment: MrComment = {
    author: note.author.username,
    source,
    body: note.body,
    at: note.created_at,
  }
  if (source === 'ai-review') comment.escalated = /escalat/i.test(note.body)
  return comment
}

export function mapDetail(
  mr: GitLabMrJson,
  changes: GitLabChange[],
  notes: GitLabNote[],
): MrDetail {
  return {
    ...mapSummary(mr),
    description: mr.description ?? '',
    sourceBranch: mr.source_branch ?? '',
    targetBranch: mr.target_branch ?? '',
    changedFiles: changes.map((c) => ({ path: c.new_path, ...countDiff(c.diff) })),
    comments: notes.filter((n) => !n.system).map(mapComment),
  }
}
