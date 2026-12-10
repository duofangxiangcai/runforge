// The GitLab merge-request label the AI-review worker (REQ-0028) sets on an MR it reviewed cleanly.
// It records one fact: an AI reviewer ran over the MR's current head and posted its advisory review.
//
// It is deliberately NOT spelled like any `AI-Contribution` commit trailer value
// (`ai-contribution-rule.ts`). The trailer value `ai-reviewed` states that the DEVELOPER personally
// reviewed AI-written code; a label set by a bot can never make that claim. Neither this label nor
// its legacy spelling below is ever evidence of a human review: the human-review record is the
// trailer (plus `Reviewed-By:`) that station 4 reads off the merge commit or the MR description.
export const AI_REVIEW_DONE_LABEL = 'ai-review-done'

// Spellings older worker builds set before the rename (they used `ai-reviewed`, which collided with
// the trailer value). MRs labelled back then keep that label in GitLab, so readers accept it as an
// alias of `AI_REVIEW_DONE_LABEL`. Read only: nothing writes these any more.
export const LEGACY_AI_REVIEW_DONE_LABELS: readonly string[] = ['ai-reviewed']

// True when an MR's labels say the AI reviewer has reviewed it, in the current or a legacy spelling.
export function hasAiReviewDoneLabel(labels: readonly string[]): boolean {
  return (
    labels.includes(AI_REVIEW_DONE_LABEL) ||
    LEGACY_AI_REVIEW_DONE_LABELS.some((legacy) => labels.includes(legacy))
  )
}

// An MR's AI review state as the MR page and the review worker both read it from GitLab labels:
// - `ai-review-done`: the AI reviewer ran (label `AI_REVIEW_DONE_LABEL` or a legacy spelling); never a
//   human review.
// - `human` / `ai-auto`: authorship labels (`human` = human-written, `ai-auto` = AI-written and not
//   reviewed by a person). They say who wrote the change, not who reviewed it.
// - `none`: no such label, i.e. no AI review yet.
export const MR_AI_REVIEW_STATES = ['human', 'ai-review-done', 'ai-auto', 'none'] as const
export type MrAiReview = (typeof MR_AI_REVIEW_STATES)[number]

// The single label mapper. `ai-auto` wins over the AI review label (an MR an agent wrote unreviewed is
// the thing to flag even once the AI reviewer has run), and no recognised label is `none`.
export function aiReviewFromLabels(labels: readonly string[]): MrAiReview {
  if (labels.includes('ai-auto')) return 'ai-auto'
  if (hasAiReviewDoneLabel(labels)) return 'ai-review-done'
  if (labels.includes('human')) return 'human'
  return 'none'
}
