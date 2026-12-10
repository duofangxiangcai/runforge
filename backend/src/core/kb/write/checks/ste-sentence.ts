import { proseOf, sentencesOf } from './prose'
import type { CorpusPage, MechanicalFinding } from '../write-shapes'

// The four sentence-level rules of the writing standard's self-lint that need no judgement: a
// sentence over the word limit, a semicolon, an em dash, a contraction. Each is decidable from the
// characters, which is exactly why the guidelines forbid sending them to a model: "Any guideline
// that can be automatically checked MUST be checked by the harness, not by the review Agent."
//
// These rules apply inside a table cell and inside a list item, and they are never a reason to turn
// a table into sentences — that trade is `UC-DOCGL-11`, and it needs reading, so the reviewer owns
// it. This file itself parses none of that structure: `sentencesOf` (`prose.ts`) is where a table
// cell and a list item become their own units, so a cell's words are never counted together with its
// neighbour's. What is left here is only the four character-level rules, applied to whatever unit
// `sentencesOf` hands over.

// The standard's self-lint reads "Any sentence over 20 words? Split it."
export const MAX_SENTENCE_WORDS = 20

// Five of the six contraction suffixes are unambiguous: nothing in English pluralizes or possesses
// with `'t`, `'re`, `'ve`, `'ll`, `'d` or `'m`, so any word carrying one of them is a contraction and
// nothing else. `'s` is not on this list on purpose — it is also the possessive, and "the parser's
// output" is exactly the shape technical prose is full of. A check that flagged every `'s` would
// fire on most pages that use a possessive at all, which is the failure the banned-words check is
// careful to avoid: a finding nobody would call a violation teaches its reader to stop trusting the
// gate, and a gate nobody trusts still blocks drafts.
const NON_S_SUFFIX = /\b[A-Za-z]+['’](?:t|re|ve|ll|d|m)\b/g

// So `'s` is handled separately, against a closed list of the stems that actually form a
// contraction with it. Unlike the suffix list above, this is a dictionary — but a small, fixed one:
// English has finitely many pronouns and question-words that take `'s` as "is" or "has", and no
// noun is ever on the list, because a noun's `'s` is always possessive. That is the same shape the
// term-variants check uses a closed list for and no dictionary for banned words: the set of `'s`
// contractions does not grow the way the set of possessable nouns does, so enumerating it is sound
// where enumerating nouns would not be. Do not fold this back into `NON_S_SUFFIX` — that would
// reintroduce the genitive false positive this split exists to remove.
const S_CONTRACTION_STEMS = ['it', 'that', 'there', 'what', 'let', 'here', 'who', 'he', 'she']
const S_CONTRACTION = new RegExp(`\\b(?:${S_CONTRACTION_STEMS.join('|')})['’]s\\b`, 'gi')

// Both patterns' matches, in the order they appear in the prose. A single combined regex would
// have to inline the stem list into an alternation with the other five suffixes, which is exactly
// the merge the comments above warn against, so the two are matched separately and merged by index
// instead.
const contractionsOf = (prose: string): string[] =>
  [...prose.matchAll(NON_S_SUFFIX), ...prose.matchAll(S_CONTRACTION)]
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    .map((match) => match[0])

const wordCount = (sentence: string): number =>
  sentence.split(/\s+/).filter((w) => /[A-Za-z0-9]/.test(w)).length

// The first few words, so a finding points at a sentence the author can find on the page. The whole
// sentence would be the thing that is too long, repeated inside the message about its length.
const opening = (sentence: string): string => sentence.split(/\s+/).slice(0, 6).join(' ')

/**
 * Flags, for every drafted page, a sentence past the word limit, a semicolon, an em dash and a
 * contraction — the four sentence-level rules of `UC-DOCGL-4`'s first scenario that a machine can
 * settle without reading for meaning.
 *
 * Reads `proseOf(page.content)` rather than the raw page, so a fenced code block, an inline code
 * span or a link target never contributes a finding: those are exactly the four constructs the
 * writing standard excludes ("does not apply to code, identifiers, or command syntax"), and
 * `proseOf` is where that exclusion already lives. This file does not parse Markdown structure
 * itself, but `sentencesOf` does the minimum needed to keep a table cell and a list item from being
 * read as part of their neighbour, without this check having an opinion on whether the table or list
 * is the right shape for the content — that judgement is `UC-DOCGL-11`'s, not this one's.
 *
 * Pure: no store, no I/O, no page state. The order is fixed and part of the contract: drafted page
 * order, and within one page, the sentence-length findings in the order the sentences appear,
 * then the semicolon finding, then the em dash finding, then one finding per contraction in the
 * order it appears in the prose.
 */
export function checkSteSentence(drafted: CorpusPage[]): MechanicalFinding[] {
  const findings: MechanicalFinding[] = []

  for (const page of drafted) {
    const prose = proseOf(page.content)
    const flag = (detail: string): void => {
      findings.push({ check: 'ste-sentence', page: page.path, detail })
    }

    for (const sentence of sentencesOf(prose)) {
      const words = wordCount(sentence)
      if (words > MAX_SENTENCE_WORDS) {
        flag(
          `the sentence starting "${opening(sentence)}" runs to ${words} words, past the ` +
            `${MAX_SENTENCE_WORDS} the writing standard sets; split it`,
        )
      }
    }

    if (prose.includes(';')) {
      flag('the page uses a semicolon; write two sentences instead')
    }
    if (prose.includes('—')) {
      flag('the page uses an em dash, and the writing standard asks for two sentences instead')
    }
    for (const text of contractionsOf(prose)) {
      flag(`the page writes the contraction "${text}", and the writing standard expands it`)
    }
  }

  return findings
}
