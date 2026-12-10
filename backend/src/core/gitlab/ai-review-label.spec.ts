import { AI_CONTRIBUTION_VALUES } from './ai-contribution-rule'
import {
  AI_REVIEW_DONE_LABEL,
  LEGACY_AI_REVIEW_DONE_LABELS,
  MR_AI_REVIEW_STATES,
  aiReviewFromLabels,
  hasAiReviewDoneLabel,
} from './ai-review-label'

describe('the AI review done label', () => {
  it('is spelled unlike every commit trailer value, so it cannot be read as a human review', () => {
    expect(AI_REVIEW_DONE_LABEL).toBe('ai-review-done')
    expect(AI_CONTRIBUTION_VALUES as readonly string[]).not.toContain(AI_REVIEW_DONE_LABEL)
  })

  it('keeps the old worker spelling as a read-only legacy alias', () => {
    expect(LEGACY_AI_REVIEW_DONE_LABELS).toEqual(['ai-reviewed'])
  })

  it('recognises the current label and the legacy alias, and nothing else', () => {
    expect(hasAiReviewDoneLabel(['ai-review-done'])).toBe(true)
    expect(hasAiReviewDoneLabel(['sensitive', 'ai-reviewed'])).toBe(true)
    expect(hasAiReviewDoneLabel(['human'])).toBe(false)
    expect(hasAiReviewDoneLabel(['ai-auto'])).toBe(false)
    expect(hasAiReviewDoneLabel([])).toBe(false)
  })
})

// The one mapper both label readers (the review worker and the MR page's BFF) use, so the two can
// never disagree on the same MR again: no label at all is `none`, a `human` label is authorship.
describe('aiReviewFromLabels', () => {
  it('reads an unlabelled MR as not reviewed', () => {
    expect(aiReviewFromLabels([])).toBe('none')
    expect(aiReviewFromLabels(['sensitive', 'x'])).toBe('none')
  })

  it('reads the AI review label in either spelling as an AI review done', () => {
    expect(aiReviewFromLabels(['ai-review-done'])).toBe('ai-review-done')
    expect(aiReviewFromLabels(['ai-reviewed'])).toBe('ai-review-done')
  })

  it('reads the authorship labels as what they say', () => {
    expect(aiReviewFromLabels(['human'])).toBe('human')
    expect(aiReviewFromLabels(['ai-auto', 'ai-review-done'])).toBe('ai-auto')
  })

  it('lists every state the mapper can answer', () => {
    expect([...MR_AI_REVIEW_STATES].sort()).toEqual(['ai-auto', 'ai-review-done', 'human', 'none'])
  })
})
