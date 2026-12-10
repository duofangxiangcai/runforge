import {
  CATEGORY_GLOSSES,
  EXCLUDED_ADDITION_CATEGORIES,
  EXCLUSION_EXCEPTION,
  OVERRIDE_DIRECTION,
} from '../excluded-categories'
import { REVIEW_SYSTEM } from '../review/review-prompt'
import { GUIDELINE_SYSTEM, renderGuidelineRequest } from './guideline-prompt'

describe('GUIDELINE_SYSTEM', () => {
  it('renders the same excluded categories the reviewer renders', () => {
    for (const category of EXCLUDED_ADDITION_CATEGORIES) {
      expect(GUIDELINE_SYSTEM).toContain(category)
      expect(REVIEW_SYSTEM).toContain(category)
    }
    expect(GUIDELINE_SYSTEM).toContain(EXCLUSION_EXCEPTION)
  })

  // The gate refused two requests the guidelines allow, because it read two categories wider than
  // they are: a hand-written list of a family's members is not an auto-generated overview, and the
  // code-path record the harness demands of the same page is not "text the code already shows".
  // MEASURED, both of them, one of them against a page whose record had already passed the write
  // gate with five entries in it.
  it('renders the glosses that keep two categories from being read wider than they are', () => {
    for (const gloss of CATEGORY_GLOSSES) {
      expect(GUIDELINE_SYSTEM).toContain(gloss)
      expect(REVIEW_SYSTEM).toContain(gloss)
    }
  })

  it('carries the one-directional override sentence verbatim, as the reviewer does', () => {
    expect(GUIDELINE_SYSTEM).toContain(OVERRIDE_DIRECTION)
    expect(REVIEW_SYSTEM).toContain(OVERRIDE_DIRECTION)
  })

  it('asks about a request and never about a draft, because none exists yet', () => {
    expect(GUIDELINE_SYSTEM).toContain('"verdict"')
    expect(GUIDELINE_SYSTEM).not.toContain('REMOVAL DIFF')
  })
})

describe('renderGuidelineRequest', () => {
  it('hands the words of the caller over verbatim', () => {
    const rendered = renderGuidelineRequest({
      text: 'add the ticket number and the merge request comments to the retry page',
      direction: 'add',
      moment: 'request',
    })
    expect(rendered).toContain('add the ticket number and the merge request comments')
  })

  it('says which moment this is, because the same rule runs at both', () => {
    const first = renderGuidelineRequest({ text: 'x', direction: 'add', moment: 'request' })
    const later = renderGuidelineRequest({ text: 'x', direction: 'add', moment: 'feedback' })
    expect(first).toContain('a first request')
    expect(later).toContain('feedback on a draft')
    expect(first).not.toBe(later)
  })
})
