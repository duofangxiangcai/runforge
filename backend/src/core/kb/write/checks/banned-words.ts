import { escapeRegExp } from '../../../util/escape-regexp'
import { proseOf } from './prose'
import { BANNED_WORDS } from './word-lists'
import type { CorpusPage, MechanicalFinding } from '../write-shapes'

// The writing standard's "No marketing adjectives" rule, as its own check because `UC-DOCGL-4`
// asserts it as its own clause.
//
// A word boundary on both sides, which is what keeps "robustness" from reporting as "robust". The
// distinction is worth the regex: a check that fires on a substring teaches its readers to ignore
// it, and a mechanical check nobody reads is worse than none, because it still blocks drafts.

/**
 * Flags every drafted page that uses a banned marketing adjective. Pure: it reads the prose after
 * code blanking, so it needs neither the store nor the workspace.
 *
 * The order is fixed and part of the contract: drafted page order, and within one page the order
 * of `BANNED_WORDS` (not the order adjectives appear in the text), because the word list is the
 * authoritative sequence the standard maintains.
 */
export function checkBannedWords(drafted: CorpusPage[]): MechanicalFinding[] {
  const findings: MechanicalFinding[] = []

  for (const page of drafted) {
    const prose = proseOf(page.content)
    for (const word of BANNED_WORDS) {
      const pattern = new RegExp(`(?<![A-Za-z0-9-])${escapeRegExp(word)}(?![A-Za-z0-9-])`, 'i')
      if (pattern.test(prose)) {
        findings.push({
          check: 'banned-words',
          page: page.path,
          detail:
            `the page uses the marketing adjective "${word}"; say what the thing does instead of ` +
            'how good it is',
        })
      }
    }
  }

  return findings
}
