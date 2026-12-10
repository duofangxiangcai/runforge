import {
  CATEGORY_GLOSSES,
  EXCLUDED_ADDITION_CATEGORIES,
  EXCLUSION_EXCEPTION,
  OVERRIDE_DIRECTION,
  renderExcludedCategories,
} from './excluded-categories'
import { REVIEW_SYSTEM } from './review/review-prompt'

// Nothing here repeats the list. A `toEqual` against the six strings written one screen below is a
// change detector: it goes red on any edit to the list and it can never catch the failure this
// module exists to prevent, which is one reader carrying a list the other does not. The assertions
// that CAN catch that are the two anti-drift cases at the bottom, plus the one in
// `agent/guideline-prompt.spec.ts`, and all three loop over the constant rather than over literals.

describe('EXCLUDED_ADDITION_CATEGORIES', () => {
  it('is a non-empty list that names no category twice', () => {
    expect(EXCLUDED_ADDITION_CATEGORIES.length).toBeGreaterThan(0)
    expect(new Set(EXCLUDED_ADDITION_CATEGORIES).size).toBe(EXCLUDED_ADDITION_CATEGORIES.length)
  })

  it('carries the exception, so the list cannot be read as forbidding a divergent house rule', () => {
    expect(EXCLUSION_EXCEPTION).toContain('NOT excluded')
  })
})

describe('renderExcludedCategories', () => {
  // The length is asserted against the constants rather than against a number, because the shape is
  // the fact worth pinning: the lead-in and the list on one line, the exception on the second, and
  // one line per gloss after it. An earlier version of this case pinned the literal 2, which is why
  // it went red when the glosses arrived: it was reading the count of the lines as the rule.
  it('puts the caller lead-in in front of the list, then the exception, then the glosses', () => {
    const lines = renderExcludedCategories('7. Whether any addition falls in an excluded category:')
    expect(lines).toHaveLength(2 + CATEGORY_GLOSSES.length)
    expect(lines[0].startsWith('7. Whether any addition falls in an excluded category:')).toBe(true)
    for (const category of EXCLUDED_ADDITION_CATEGORIES) {
      expect(lines[0]).toContain(category)
    }
    expect(lines[1]).toBe(EXCLUSION_EXCEPTION)
    expect(lines.slice(2)).toEqual([...CATEGORY_GLOSSES])
  })

  // Both glosses answer a MEASURED refusal of a request the guidelines allow, and each says what
  // its category is not: an auto-generated overview is one a tool produces, and the front matter
  // record the harness requires is not "text the code already shows".
  it('glosses the two categories a bare list gets read wider than it is', () => {
    const lines = renderExcludedCategories('Refuse the request when what it adds falls in one:')
    const glosses = lines.slice(2).join('\n')
    expect(glosses).toContain('auto-generated overview')
    expect(glosses).toContain('not one')
    expect(glosses).toContain('code paths')
    expect(glosses).toContain('never excluded')
  })
})

describe('the reviewer renders the shared list', () => {
  // What the extraction did NOT preserve, said here so no assertion below implies it did: item 7
  // used to be four hand-written lines wrapped at 100 characters, with the exception sentence
  // trailing the fourth one. It is now two lines, and the exception has a line of its own. The
  // model therefore reads different TEXT, and an assertion that each category still appears
  // somewhere in `REVIEW_SYSTEM` would be no evidence either way: a category could have moved
  // into another checklist item entirely and still satisfy it.
  //
  // What survived is what the reviewer is ASKED, and that is what this case pins: one item 7,
  // naming every category of the shared constant and no fewer, plus the exception as a whole line
  // rather than a substring that happens to occur.
  it('still asks item 7 about every category, in one line now rather than four', () => {
    const lines = REVIEW_SYSTEM.split('\n')
    const item7 = lines.filter((line) => line.startsWith('7.'))
    expect(item7).toHaveLength(1)
    for (const category of EXCLUDED_ADDITION_CATEGORIES) {
      expect(item7[0]).toContain(category)
    }
    expect(lines).toContain(EXCLUSION_EXCEPTION)
  })

  it('carries the one-directional override sentence verbatim', () => {
    expect(REVIEW_SYSTEM).toContain(OVERRIDE_DIRECTION)
  })

  // The glosses reach the reviewer for the same reason the categories do: the reviewer judges a
  // finished draft against the same six words, so a gloss that reached only the request gate would
  // let a request through that the reviewer then refuses on the reading the gloss corrects.
  it('carries every gloss, so both readers read the categories the same way', () => {
    for (const gloss of CATEGORY_GLOSSES) {
      expect(REVIEW_SYSTEM).toContain(gloss)
    }
  })
})
