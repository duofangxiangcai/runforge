import { describe, expect, it } from 'vitest'
import { aiTag, awaitingReview, ciTag, filterMrs, stateTag } from './filters'
import { AI_REVIEW_STATES, type MrSummary } from './contract'

const mk = (over: Partial<MrSummary> = {}): MrSummary => ({
  iid: '1',
  project: 'example/a',
  title: 'feat: thing',
  author: 'wang',
  state: 'open',
  ci: 'passed',
  aiReview: 'none',
  sensitive: false,
  webUrl: 'https://gitlab/x',
  ...over,
})

describe('filterMrs', () => {
  const mrs = [
    mk({
      iid: '1',
      state: 'open',
      ci: 'passed',
      aiReview: 'none',
      author: 'wang',
      project: 'example/a',
    }),
    mk({
      iid: '2',
      state: 'merged',
      ci: 'failed',
      aiReview: 'ai-review-done',
      author: 'becker',
      project: 'example/b',
    }),
    mk({
      iid: '3',
      state: 'open',
      ci: 'failed',
      aiReview: 'human',
      author: 'wang',
      project: 'example/a',
      title: 'fix: retry',
    }),
  ]

  it('returns everything with no filter', () => {
    expect(filterMrs(mrs)).toHaveLength(3)
  })

  it('filters by each facet (AND)', () => {
    expect(filterMrs(mrs, { state: 'open' }).map((m) => m.iid)).toEqual(['1', '3'])
    expect(filterMrs(mrs, { ci: 'failed' }).map((m) => m.iid)).toEqual(['2', '3'])
    expect(filterMrs(mrs, { aiReview: 'none' }).map((m) => m.iid)).toEqual(['1'])
    expect(filterMrs(mrs, { author: 'becker' }).map((m) => m.iid)).toEqual(['2'])
    expect(filterMrs(mrs, { project: 'example/a', state: 'open' }).map((m) => m.iid)).toEqual([
      '1',
      '3',
    ])
  })

  it('searches across id, title, author and project', () => {
    expect(filterMrs(mrs, { query: 'retry' }).map((m) => m.iid)).toEqual(['3'])
    expect(filterMrs(mrs, { query: 'becker' }).map((m) => m.iid)).toEqual(['2'])
    expect(filterMrs(mrs, { query: 'example/a' }).map((m) => m.iid)).toEqual(['1', '3'])
  })
})

describe('awaitingReview (KPI #4 gap)', () => {
  it('is true for an open MR with no AI review', () => {
    expect(awaitingReview(mk({ state: 'open', aiReview: 'none' }))).toBe(true)
  })
  it('is false once reviewed or once merged', () => {
    expect(awaitingReview(mk({ aiReview: 'ai-review-done' }))).toBe(false)
    expect(awaitingReview(mk({ state: 'merged', aiReview: 'none' }))).toBe(false)
  })
})

describe('badge mapping', () => {
  it('maps state to a tag type', () => {
    expect(stateTag('merged')).toBe('success')
    expect(stateTag('closed')).toBe('danger')
    expect(stateTag('open')).toBe('')
  })
  it('maps CI to a tag type', () => {
    expect(ciTag('passed')).toBe('success')
    expect(ciTag('failed')).toBe('danger')
    expect(ciTag('running')).toBe('warning')
  })
  it('flags a missing AI review as the actionable (danger) state', () => {
    expect(aiTag('none')).toBe('danger')
    expect(aiTag('ai-review-done')).toBe('success')
  })
})

describe('the MR AI-review marker', () => {
  it('names the AI review done state without the human-review trailer value', () => {
    expect(AI_REVIEW_STATES).toContain('ai-review-done')
    expect(AI_REVIEW_STATES as string[]).not.toContain('ai-reviewed')
  })
})
