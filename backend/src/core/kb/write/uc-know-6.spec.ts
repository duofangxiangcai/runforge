import { ucScenario } from '../../testing/uc-scenario'
import { parseFrontMatter } from '../front-matter'
import { checkCopyState } from './checks/copy-state'
import type { CorpusPage } from './write-shapes'

// `UC-KNOW-6`'s claims (WP-39.6, D11): "Every page copied from another store declares mirrored or
// migrated". The use-case's two scenarios split cleanly:
//
//   * *The recorded state is per page* is claimed here over `checks/copy-state.ts`, which is the
//     check that answers one of the corpus's own open questions rather than inventing a rule: a page
//     declaring neither state had no check (know-knowledge-and-context-architecture.md:962-963), and
//     `checkCopyState` is that check.
//   * *A standards page states which state holds* is claimed at the bottom over the pinned front
//     matter of the migrated standards pages (`WP-40.10`).
//
// Why the claim reads the page's own front matter as well as the check: the scenario's "Then" is
// about the PAGE ("Then the page states that recorded state", :161), so the assertion has to show
// that the recorded state reaches a reader as the page's own declaration. `parseFrontMatter` is that
// reader (`front-matter.ts`), and it is the same one the check uses, so the two halves of the
// scenario are asserted over one parser instead of over a fixture that spells the fact twice.

const WIKI = 'general-wiki'

// A real origin, because `readOrigin` refuses a blank one: a test that means "the owner recorded
// this page's origin" has to record one (`front-matter.ts`, `readOrigin`).
const ORIGIN = 'https://wiki.example.com/display/ENG/coding-style'

// The state the knowledge base owner recorded for the copied pages below. `migrated` rather than
// `mirrored` on purpose: a migrated page belongs to the wiki and the original is marked stale
// (:144-146), so it is the state whose per-page-ness has consequences, and it is also the one the
// code-path check does NOT exempt.
const RECORDED = 'migrated'

// The `layer` is L3 for every page here and never read by this check: `checkCopyState` judges the
// page's own front matter and the caller's import set, and nothing else (`checks/copy-state.ts`).
// It is filled in because `CorpusPage` carries it, not because the check consults it.
function copiedPage(path: string, lines: string[]): CorpusPage {
  return {
    wiki: WIKI,
    path,
    layer: 'L3',
    content: ['---', ...lines, '---', '', 'The page body.', ''].join('\n'),
  }
}

// A page that says which state holds and what it is a copy of, which is the whole of the
// declaration the use-case asks for (:144-145).
function declaring(path: string): CorpusPage {
  return copiedPage(path, [`copy-state: ${RECORDED}`, `origin: '${ORIGIN}'`])
}

ucScenario(
  { uc: 'UC-KNOW-6', anchor: '9b12727e', scenario: 'The recorded state is per page' },
  () => {
    // "Given a page copied from another store / And a state that the knowledge base owner recorded
    // for that page / Then the page states that recorded state" (:159-161). The page states it, so
    // the parser reads back exactly what was recorded and the check has nothing to report.
    const recorded = declaring('guidelines/standards/style.md')
    expect(parseFrontMatter(recorded.content).facts).toEqual({
      copyState: RECORDED,
      origin: ORIGIN,
    })
    // The path is named as an import as well, which is the harder direction: a page the caller
    // KNOWS to be a copy still passes, because it declared both halves itself.
    expect(checkCopyState([recorded], new Set([recorded.path]))).toEqual([])

    // "And no recorded state covers a whole space" (:162), which is the load-bearing half. Three
    // pages of one space in ONE call, so the check sees the neighbours it would have to inherit
    // from if it inherited at all:
    //   * a directory-mate that declares the recorded state,
    //   * the page named after the directory itself, which is the closest thing a wiki has to a
    //     parent page, declaring it too,
    //   * and a third page of the same directory that declares nothing and is a copy.
    const mate = declaring('guidelines/standards/security.md')
    const parent = declaring('guidelines/standards.md')
    const silent = copiedPage('guidelines/standards/testing.md', ['summary: notes'])

    // Exactly one finding, and it names the page that declared nothing. A space-wide default is
    // precisely how one authoritative copy becomes two (:145-147): the page that inherited it never
    // said anything, and nobody afterwards can tell whether the inheritance was meant.
    expect(checkCopyState([parent, mate, silent], new Set([silent.path]))).toEqual([
      {
        check: 'copy-state',
        page: silent.path,
        detail: 'the page is a recorded import and declares neither a copy state nor an origin',
      },
    ])

    // And the other direction of the same rule, so the claim does not over-reach: the two
    // declarations do not implicate the third page either. A page nobody named and that declares
    // neither half is an original, not a silent fork, since not every wiki page is a copy.
    expect(checkCopyState([parent, mate, silent])).toEqual([])
  },
)

// The standards were migrated into the general wiki by `WP-40.10`. The front matter of three of
// those pages is pinned below byte for byte, as `general-wiki` holds them at `1c806da1`, so the
// claim reads the declarations the wiki really carries rather than a fixture written for the test.
// Steps 3 and 4 are conditional since ruling D14 (2026-10-15): they bind only a MIRRORED standard,
// and the pinned pages are migrated, which the claim asserts rather than assumes.
const PINNED_STANDARDS: Record<string, string> = {
  'guidelines/testing.md': 'workbench-demo/ai-first-development@d8cb396:specification/testing.md',
  'guidelines/security.md': 'workbench-demo/ai-first-development@d8cb396:specification/security.md',
  'guidelines/git-convention.md':
    'workbench-demo/ai-first-development@d8cb396:specification/git-convention.md',
}

ucScenario(
  { uc: 'UC-KNOW-6', anchor: '20dd0902', scenario: 'A standards page states which state holds' },
  () => {
    const pages = Object.entries(PINNED_STANDARDS).map(([path, origin]) =>
      copiedPage(path, ['copy-state: migrated', `origin: ${origin}`, 'code-paths: none']),
    )
    for (const page of pages) {
      // Given an engineering standard page in the general wiki / Then the page states mirrored or
      // migrated: the reader the checks use finds the state and the origin it is a copy of.
      const facts = parseFrontMatter(page.content).facts
      expect(facts).toMatchObject({ copyState: 'migrated', origin: PINNED_STANDARDS[page.path] })
      // And if the page is mirrored ...: it is not, so no delta is owed for it.
      expect(facts.copyState).not.toBe('mirrored')
    }
    // The copy-state check, which refuses a page that states only half, has nothing to report.
    expect(checkCopyState(pages, new Set(pages.map((page) => page.path)))).toEqual([])
  },
)
