import { parseFrontMatter } from '../../front-matter'
import type { CorpusPage, MechanicalFinding } from '../write-shapes'

// The copy-state check of `UC-KNOW-6` (D3): "A copied page has two admissible states. The page says
// which state holds. A mirrored page is refreshed from the origin, and a correction goes to the
// original. A migrated page belongs to the wiki, and the original is marked stale. The state that must
// not exist is two authoritative copies. A page that declares neither state is the silent fork this
// rule prevents. That state is also the default outcome of a well-meant one-off import. The knowledge
// base owner picks the state per page." (know-knowledge-and-context-architecture.md:144-149).
//
// The second half comes from `UC-KNOW-31`: "An import is a write, so the draft chain gates it ... The
// import records the origin of the page. A one-off import that skips the gate is what produces two
// authoritative copies." (:881-883). So the two facts are one check: a state without an origin names
// nothing to refresh from or to correct, and an origin without a state is the silent fork. Splitting
// them into two checks would let a page satisfy one and fail the other with no reader seeing that the
// same page is the subject of both.
//
// This check answers one of the corpus's own open questions rather than inventing a rule: `UC-KNOW-6`
// records that a page declaring neither state has no check (`:962-963`), and this is that check (plan
// decision, section on the corpus's open questions).

/**
 * Flags every drafted page that is a copy and does not say, readably, which of the two admissible
 * states holds and what it is a copy of.
 *
 * `imported` names the paths the caller knows to be imports, which is what makes the FIRST import of
 * `UC-KNOW-31` reportable: at that moment the page has declared nothing yet, so the page itself cannot
 * be the source of the fact. It is optional because the ordinary draft carries no import, and it is a
 * `ReadonlySet` so a check cannot add to its caller's material. Membership is an exact match on
 * `path`: both sides are assembled by the same service out of the same git tree, and a second path
 * normalisation here would be a second place for the two to disagree, the way `layer.ts` declines to
 * resolve `..` for the same reason. A path spelled differently by the caller therefore reads as no
 * import, which is named here rather than left to be discovered.
 *
 * Pure: the page's own front matter and the given set, no store and no I/O. The order is fixed and
 * part of the contract: drafted page order, and within one page the unreadable finding first.
 */
export function checkCopyState(
  drafted: CorpusPage[],
  imported?: ReadonlySet<string>,
): MechanicalFinding[] {
  const findings: MechanicalFinding[] = []
  for (const page of drafted) {
    // **The page's own front matter and nothing else.** No sibling, no parent, no directory default,
    // which is `UC-KNOW-6`'s "no recorded state covers a whole space" (:161-163) written as code
    // rather than as a comment: a space-wide default is precisely how one authoritative copy becomes
    // two, because the page that inherited it never said anything and nobody can tell whether the
    // inheritance was meant.
    const parsed = parseFrontMatter(page.content)

    // Reported for every page, copied or not, and deliberately not gated on the page being a copy: a
    // page that misspells `mirrored` has an undefined `copyState`, so gating would make it
    // indistinguishable from a page that never declared one, and "never declared one" is the answer
    // that produces no finding at all. That is the fail-open direction, and it is the whole reason
    // `parseFrontMatter` reports readability separately from the facts (`front-matter.ts:48-52`).
    if (parsed.malformed) {
      findings.push({
        check: 'copy-state',
        page: page.path,
        detail: 'the copy-state declaration is not readable',
      })
    }

    const declaresOrigin = parsed.facts.origin !== undefined
    const declaresState = parsed.facts.copyState !== undefined
    // Either half of a copy declaration makes the page a copy, and so does the caller naming it. A
    // page with neither, that nobody named, is an original: not every wiki page is a copy, and a
    // check that demanded a state from every page would report the whole wiki and produce the
    // permanently non-empty list that plan decision 6 declines for the same reason.
    const namedAsImport = imported?.has(page.path) ?? false

    if (declaresOrigin && declaresState) {
      continue
    }
    if (declaresOrigin) {
      findings.push({
        check: 'copy-state',
        page: page.path,
        detail:
          `the page declares the origin "${parsed.facts.origin}" but neither mirrored nor ` +
          `migrated, which is the silent fork of UC-KNOW-6`,
      })
      continue
    }
    if (declaresState) {
      findings.push({
        check: 'copy-state',
        page: page.path,
        detail:
          `the page declares the copy state "${parsed.facts.copyState}" but no origin, so it ` +
          `names nothing to refresh from or to correct`,
      })
      continue
    }
    if (namedAsImport) {
      // ONE finding rather than the two the branches above would give, because a page whose block
      // says nothing has one problem and one fix: the import wrote no declaration. Two findings would
      // read as two independent omissions, and a bulk import would then report twice its own size,
      // which is how a finding list stops being read. The detail names both halves, so nothing is
      // lost by collapsing them.
      findings.push({
        check: 'copy-state',
        page: page.path,
        detail: 'the page is a recorded import and declares neither a copy state nor an origin',
      })
    }
  }
  return findings
}
