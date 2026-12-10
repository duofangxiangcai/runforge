import type { AiReviewState, CiStatus, MrFilters, MrState, MrSummary } from './contract'

// Pure list logic (DESIGN-0004 §filters). Filtering + search + badge mapping live here, DOM-free and
// unit-tested, so the view stays a thin renderer. `filterMrs` applies every set facet (AND) plus a
// free-text search over id · title · author · project.

export function filterMrs(mrs: MrSummary[], f: MrFilters = {}): MrSummary[] {
  const q = f.query?.trim().toLowerCase() ?? ''
  return mrs.filter((mr) => {
    if (f.state && mr.state !== f.state) return false
    if (f.ci && mr.ci !== f.ci) return false
    if (f.aiReview && mr.aiReview !== f.aiReview) return false
    if (f.author && mr.author !== f.author) return false
    if (f.project && mr.project !== f.project) return false
    if (q) {
      const hay = `${mr.iid} ${mr.title} ${mr.author} ${mr.project}`.toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })
}

// True when an MR is open (or draft) and still has no AI review — the KPI #4 gap.
export function awaitingReview(mr: MrSummary): boolean {
  return (mr.state === 'open' || mr.state === 'draft') && mr.aiReview === 'none'
}

// ---- Badge type mapping (Ui tag `type`) ----------------------------------------------------
// Kept pure so the same mapping is used by the list, the detail panel, and the Home card.

type TagType = 'success' | 'warning' | 'info' | 'danger' | ''

export function stateTag(state: MrState): TagType {
  switch (state) {
    case 'merged':
      return 'success'
    case 'closed':
      return 'danger'
    case 'draft':
      return 'info'
    default:
      return ''
  }
}

export function ciTag(ci: CiStatus): TagType {
  switch (ci) {
    case 'passed':
      return 'success'
    case 'failed':
      return 'danger'
    case 'running':
      return 'warning'
    default:
      return 'info'
  }
}

export function aiTag(ai: AiReviewState): TagType {
  switch (ai) {
    case 'ai-review-done':
      return 'success'
    case 'ai-auto':
      return 'warning'
    case 'human':
      return 'info'
    case 'none':
      return 'danger' // a missing review is the thing to act on
    default:
      return ''
  }
}
