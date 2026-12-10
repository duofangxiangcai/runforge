import { checkCopyState } from './copy-state'
import type { CorpusPage } from '../write-shapes'

// An origin that parses. `readOrigin` rejects a blank string, so a test that means "an origin is
// declared" has to declare a real one.
const ORIGIN = "origin: 'https://example.invalid/standards/style'"

function pageWith(lines: string[]): string {
  return ['---', ...lines, '---', '', 'The page body.', ''].join('\n')
}

function page(overrides: Partial<CorpusPage>): CorpusPage {
  return {
    wiki: 'general-wiki',
    path: 'general/standards/style',
    layer: 'L3',
    content: '',
    ...overrides,
  }
}

describe('checkCopyState', () => {
  describe('a page that is not a copy', () => {
    // Not every wiki page is a copy. A check that demanded a copy state from every page would
    // report the whole wiki, and a permanently non-empty list is one nobody reads (plan decision 6
    // declines a second such list for the same reason).
    it('reports nothing for a page that declares neither and was not imported', () => {
      expect(checkCopyState([page({ content: pageWith(['summary: notes']) })])).toEqual([])
    })

    it('reports nothing for a page with no front matter at all', () => {
      expect(checkCopyState([page({ content: 'Just prose.\n' })])).toEqual([])
    })

    it('reports nothing for an empty page', () => {
      expect(checkCopyState([page({ content: '' })])).toEqual([])
    })

    it('reports nothing for a page that declares only a code-path record', () => {
      const content = pageWith(['code-paths:', "  - 'backend:src/**'"])
      expect(checkCopyState([page({ content })])).toEqual([])
    })
  })

  describe('a page that declares an origin', () => {
    // `UC-KNOW-6`: "A page that declares neither state is the silent fork this rule prevents"
    // (know-knowledge-and-context-architecture.md:146-147).
    it('reports an origin with no copy state', () => {
      const findings = checkCopyState([page({ content: pageWith([ORIGIN]) })])
      expect(findings).toHaveLength(1)
      expect(findings[0].check).toBe('copy-state')
      expect(findings[0].page).toBe('general/standards/style')
      expect(findings[0].detail).toContain('neither mirrored nor migrated')
    })

    it.each(['mirrored', 'migrated'] as const)(
      'reports nothing for an origin declared together with %s',
      (state) => {
        const content = pageWith([ORIGIN, `copy-state: ${state}`])
        expect(checkCopyState([page({ content })])).toEqual([])
      },
    )
  })

  describe('a page that declares a copy state and no origin', () => {
    // `UC-KNOW-31`: "The import records the origin of the page" (:882). A page claiming to be
    // mirrored without naming what it mirrors can be neither refreshed nor corrected, which is the
    // whole content of the mirrored state (:145-146).
    it.each(['mirrored', 'migrated'] as const)('reports %s declared with no origin', (state) => {
      const findings = checkCopyState([page({ content: pageWith([`copy-state: ${state}`]) })])
      expect(findings).toHaveLength(1)
      expect(findings[0].check).toBe('copy-state')
      expect(findings[0].detail).toContain(state)
      expect(findings[0].detail).toContain('no origin')
    })
  })

  describe('the imported set', () => {
    // A path the caller names is a copy whatever the page says about itself, which is what makes the
    // first import of `UC-KNOW-31` reportable: the page has not declared anything yet.
    it('reports a named import that declares neither, once, naming both', () => {
      const drafted = [page({ content: pageWith(['summary: notes']) })]
      const findings = checkCopyState(drafted, new Set(['general/standards/style']))
      expect(findings).toHaveLength(1)
      expect(findings[0].detail).toContain('copy state')
      expect(findings[0].detail).toContain('origin')
    })

    it('reports nothing for a named import that declares both', () => {
      const drafted = [page({ content: pageWith([ORIGIN, 'copy-state: migrated']) })]
      expect(checkCopyState(drafted, new Set(['general/standards/style']))).toEqual([])
    })

    it('reports one finding about the origin for a named import that declares only a state', () => {
      const drafted = [page({ content: pageWith(['copy-state: migrated']) })]
      const findings = checkCopyState(drafted, new Set(['general/standards/style']))
      expect(findings).toHaveLength(1)
      expect(findings[0].detail).toContain('no origin')
    })

    it('reports one finding about the state for a named import that declares only an origin', () => {
      const drafted = [page({ content: pageWith([ORIGIN]) })]
      const findings = checkCopyState(drafted, new Set(['general/standards/style']))
      expect(findings).toHaveLength(1)
      expect(findings[0].detail).toContain('neither mirrored nor migrated')
    })

    it('reports nothing for a page that is not in a non-empty imported set', () => {
      const drafted = [page({ content: pageWith(['summary: notes']) })]
      expect(checkCopyState(drafted, new Set(['general/other']))).toEqual([])
    })

    it('treats an empty imported set the same as none at all', () => {
      const drafted = [page({ content: pageWith(['summary: notes']) })]
      expect(checkCopyState(drafted, new Set())).toEqual(checkCopyState(drafted))
    })
  })

  describe('a declaration that is not readable', () => {
    // The security case of this check: a page that misspells its own state must not read as a page
    // that never declared one, because "never declared one" is the answer that produces no finding.
    it('reports a page that misspells mirrored', () => {
      const findings = checkCopyState([page({ content: pageWith(['copy-state: mirrord']) })])
      expect(findings).toHaveLength(1)
      expect(findings[0].check).toBe('copy-state')
      expect(findings[0].detail).toContain('not readable')
    })

    it('reports a page whose whole front matter block throws', () => {
      const content = pageWith(['copy-state: migrated', 'origin: [unclosed'])
      const findings = checkCopyState([page({ content })])
      expect(findings).toHaveLength(1)
      expect(findings[0].detail).toContain('not readable')
    })

    it('reports a page that declares its state as an empty value', () => {
      const findings = checkCopyState([page({ content: pageWith(['copy-state:']) })])
      expect(findings).toHaveLength(1)
      expect(findings[0].detail).toContain('not readable')
    })

    // Two facts about one page: part of the block is unreadable, and what the page ends up
    // declaring is an origin with no state. Both are reported, because the fix for the first does
    // not settle the second.
    it('reports the unreadable block and the missing state separately', () => {
      const content = pageWith([ORIGIN, 'code-paths: 42'])
      const findings = checkCopyState([page({ content })])
      expect(findings.map((finding) => finding.detail)).toEqual([
        expect.stringContaining('not readable'),
        expect.stringContaining('neither mirrored nor migrated'),
      ])
    })
  })

  describe('no recorded state covers a whole space', () => {
    // The second half of `UC-KNOW-6`'s "The recorded state is per page" scenario: "no recorded state
    // covers a whole space" (:161-163). This function reads the page's own front matter and never a
    // sibling or a parent, so a neighbour's declaration cannot answer for it.
    it('does not let a directory mate that declares migrated satisfy a page that declares nothing', () => {
      const drafted = [
        page({
          path: 'general/standards/style',
          content: pageWith([ORIGIN, 'copy-state: migrated']),
        }),
        page({ path: 'general/standards/testing', content: pageWith(['summary: notes']) }),
      ]
      const findings = checkCopyState(drafted, new Set(['general/standards/testing']))
      expect(findings).toHaveLength(1)
      expect(findings[0].page).toBe('general/standards/testing')
    })

    it('does not let a parent page that declares migrated satisfy a child page', () => {
      const drafted = [
        page({ path: 'general/standards', content: pageWith([ORIGIN, 'copy-state: migrated']) }),
        page({ path: 'general/standards/style', content: pageWith(['summary: notes']) }),
      ]
      const findings = checkCopyState(drafted, new Set(['general/standards/style']))
      expect(findings).toHaveLength(1)
      expect(findings[0].page).toBe('general/standards/style')
    })
  })

  describe('order, emptiness and purity', () => {
    it('reports findings in drafted page order', () => {
      const findings = checkCopyState([
        page({ path: 'space/first', content: pageWith([ORIGIN]) }),
        page({ path: 'space/second', content: pageWith([ORIGIN, 'copy-state: mirrored']) }),
        page({ path: 'space/third', content: pageWith(['copy-state: mirrored']) }),
      ])
      expect(findings.map((finding) => finding.page)).toEqual(['space/first', 'space/third'])
    })

    it('produces nothing for an empty draft', () => {
      expect(checkCopyState([])).toEqual([])
      expect(checkCopyState([], new Set(['general/standards/style']))).toEqual([])
    })

    it('neither mutates its input nor depends on having been called before', () => {
      const drafted = [Object.freeze(page({ content: pageWith([ORIGIN]) }))]
      const imported: ReadonlySet<string> = new Set(['general/standards/style'])
      const first = checkCopyState(Object.freeze(drafted) as CorpusPage[], imported)
      const second = checkCopyState(Object.freeze(drafted) as CorpusPage[], imported)
      expect(second).toEqual(first)
      expect(imported.size).toBe(1)
    })
  })
})
