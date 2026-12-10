import { proseOf, sentencesOf } from './prose'
import { BRITISH_SPELLINGS } from './word-lists'
import type { CorpusPage, MechanicalFinding } from '../write-shapes'

// The narrow orthographic half of "one name for one thing" (`UC-DOCGL-5`). The whole-file half —
// `Nuxt server`, `Nuxt tier` and `the frontend` being one thing — is a reading task and belongs to
// the doc-review agent, which sees the whole draft. This check earns its place only because
// orthography is the one axis a model reading for meaning is weakest on: it reads straight past a
// hyphen.
//
// **No dictionary and no alias registry.** The check compares a file against ITSELF: two surface
// forms that fold to one key are evidence from the page, not from a list somebody has to maintain.
// An open-world check ("is every term the right one?") would need a registry, and every
// unregistered term would be a false positive.
//
// **One file at a time.** The corpus scenario says "a file that writes one token with a hyphen and
// without a hyphen", and the spec's open questions record that the plan does not say what happens
// when the two forms sit in two files of one draft. This check answers the scenario as written and
// stops there: reaching across files would report every draft that touches two pages written by two
// people, which is a naming question for the reviewer rather than an orthographic one.

const WORD = /[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*/g

// Hyphens, spaces and casing folded away — the three the corpus names.
const keyOf = (surface: string): string => surface.toLowerCase().replace(/[\s-]/g, '')

// Two surface forms that differ only in the case of their first character are one word at the start
// of a sentence and one in the middle of it. Reporting that pair would flag most pages in the
// corpus, and it is not what the scenario describes. Kept as its own narrow rule even after the
// hyphen requirement below, because the two answer different questions: this one is about WHERE in
// the sentence a word sits, and it still matters for a hyphenated term written at a sentence start
// ("Front-end calls it" vs "the front-end calls it") — both forms carry a hyphen, so the rule below
// alone would report the pair, and this is the one narrowing that keeps that particular pair quiet.
const onlyFirstLetterCase = (a: string, b: string): boolean =>
  a.length === b.length && a.slice(1) === b.slice(1) && a.toLowerCase() === b.toLowerCase()

// `keyOf` folds case, whitespace and hyphens together so that "front-end" and "Front End" land in
// the same colliding group at all — grouping has to be generous, because the whole point of the
// check is to catch a token written more than one way. But two corpus findings on this branch's own
// prose (52 of them, on two files) showed that generosity taken as the whole rule is wrong on its
// own: folding CASE turns emphasis, a heading, an acronym or a sentence start into a false collision
// ("NOT" against "not", "Draft Store" against "draft store", "IT" against "it"), and folding
// WHITESPACE manufactures a collision between two unrelated words that never shared a spelling at
// all ("around" against "a round", "into" against "in to", "setup" against "set up", "ahead" against
// "a head" — the last two out of this branch's own prose).
//
// The rule that separates a real finding from both of those false ones, in one line: A FINDING
// REQUIRES AT LEAST ONE OF THE COLLIDING SURFACE FORMS TO CONTAIN A HYPHEN. That is the corpus
// scenario stated literally — "a file that writes one token with a hyphen and without a hyphen" —
// and a hyphen is the one axis a model reading for meaning is genuinely weakest on: it reads straight
// past one, which is the entire reason this check earns its place over leaving the question to the
// reviewer. Case-only variation is correct prose constantly, and word-pair variation with no hyphen
// in sight is almost always two different words rather than one term spelled two ways, so neither is
// this check's business. "front-end" against "frontend" still reports, because "front-end" carries
// the hyphen; "Spring Modulith" against "Spring-Modulith" still reports for the same reason; "NOT"
// against "not" does not, and "a round" against "around" does not.
//
// This check does NOT decide the whole-draft naming question — whether "Nuxt server" and "the
// frontend" name the same thing is a reading task, and it belongs to the doc-review agent, which
// sees the whole draft. This narrowing keeps the check to the one orthographic fact it can actually
// settle from the page alone.
const hasHyphenatedForm = (forms: Set<string>): boolean => [...forms].some((f) => f.includes('-'))

// A colliding group earns a finding only when it survives both narrowings above: it is not just the
// sentence-initial-capital pair, and at least one of its forms carries a hyphen. Shared between the
// two passes below so "reportable" means one thing in both.
const isReportable = (forms: Set<string>): boolean => {
  if (forms.size < 2) return false
  const [first, second] = [...forms]
  if (forms.size === 2 && onlyFirstLetterCase(first, second)) return false
  return hasHyphenatedForm(forms)
}

/**
 * Flags, per page, one token written under two or more surface forms, plus any British spelling
 * from the fixed list.
 *
 * Pure: no store, no I/O, one page's own content decides its own findings. Order is fixed and part
 * of the contract: drafted page order, and within one page the surface-form findings (in the order
 * their key is first reached reading the page left to right) before the British-spelling findings
 * (in `BRITISH_SPELLINGS`'s own order).
 */
export function checkTermVariants(drafted: CorpusPage[]): MechanicalFinding[] {
  const findings: MechanicalFinding[] = []

  for (const page of drafted) {
    const prose = proseOf(page.content)
    const byKey = surfaceFormsByKey(prose)
    findings.push(
      ...variantFindings(page.path, byKey),
      ...britishSpellingFindings(page.path, prose),
    )
  }

  return findings
}

// Pairs are scoped to ONE SENTENCE, and within a sentence to two words with nothing but
// whitespace between them; the comparison that follows stays scoped to the whole FILE. All three
// are different knobs on purpose. A pair is only evidence that one token got written two ways
// when the two words actually sat next to each other in the author's sentence, as one phrase —
// the last word of one sentence and the first word of the next are neighbours in the character
// stream only, and a term of art is exactly what tends to close one sentence or open the next.
// Fold that seam into the flat word list and "Spring." followed by "Modulith " manufactures the
// pair "Spring Modulith" out of two words that were never meant as one name, and it then collides
// with a genuine `Spring-Modulith` written elsewhere on the same page — a false positive on the
// page most likely to use a hyphenated term of art, i.e. the page this check exists for. A comma,
// semicolon, colon, dash or closing bracket between two words means the same thing as a sentence
// break does: "front, end and infra" is a list, and its adjacent items "front" and "end" are not
// one term any more than the last word of one sentence and the first of the next are. So a pair is
// built only when the gap between the two matches is pure whitespace — checked on the match
// positions themselves, which needs no list of punctuation characters to keep up to date, unlike
// splitting the sentence on an enumerated set of separators would. The file-wide comparison is not
// the same knob as either narrowing: the whole reason to scan pairs at all is to catch one term
// spelled two ways in two different sentences (or list items) of the same page, so narrowing the
// comparison itself would silently drop the scenario this check exists to answer. A later reader
// tempted to make the scopes match should read this paragraph first.
function surfaceFormsByKey(prose: string): Map<string, Set<string>> {
  const byKey = new Map<string, Set<string>>()
  for (const sentence of sentencesOf(prose)) {
    const matches = [...sentence.matchAll(WORD)]
    const words = matches.map((m) => m[0])

    // Unigrams and adjacent pairs, because `Spring Modulith` and `Spring-Modulith` are one token
    // written two ways and only the pair sees it.
    const surfaces: string[] = [...words]
    for (let i = 0; i + 1 < words.length; i += 1) {
      const afterFirst = (matches[i].index ?? 0) + words[i].length
      const beforeSecond = matches[i + 1].index ?? 0
      if (/^\s*$/.test(sentence.slice(afterFirst, beforeSecond))) {
        surfaces.push(`${words[i]} ${words[i + 1]}`)
      }
    }

    for (const surface of surfaces) {
      const key = keyOf(surface)
      const seen = byKey.get(key) ?? new Set<string>()
      seen.add(surface)
      byKey.set(key, seen)
    }
  }
  return byKey
}

function variantFindings(pagePath: string, byKey: Map<string, Set<string>>): MechanicalFinding[] {
  const findings: MechanicalFinding[] = []
  // A folded key whose OWN colliding group is made of single words — no space in any form — names
  // a word the writer would actually retype: `front-end` to `frontend`. Collected up front so the
  // pair pass below can tell "the words in this pair are the ones that already collide" from "the
  // words in this pair never collide on their own", which is the one fact that decides whether a
  // pair finding is a second name for a first defect or the only place the defect is visible.
  const collidingWordKeys = new Set<string>()
  for (const [key, forms] of byKey) {
    if ([...forms].every((f) => !f.includes(' ')) && isReportable(forms)) {
      collidingWordKeys.add(key)
    }
  }

  for (const forms of byKey.values()) {
    if (!isReportable(forms)) continue
    if (isExplainedByAWord(forms, collidingWordKeys)) continue

    findings.push({
      check: 'term-variants',
      page: pagePath,
      detail:
        `the page writes one token under ${forms.size} surface forms: ` +
        `${[...forms].map((f) => `"${f}"`).join(', ')}; pick one and use it throughout`,
    })
  }
  return findings
}

// Suppression runs ONE way: a pair can be explained away by a unigram, never the reverse. A
// pair group is every form built from two words with a space between them (`Spring-Modulith`
// mixed with `Spring Modulith` is NOT this — one of its forms is a single word, which is
// exactly the "neither word collides alone" case the pair scan exists for, so it is reported
// regardless). For a pure pair group, if any word appearing in it is itself a word that
// collides on its own, the pair collides ONLY because that word does: fixing the word fixes
// every pair built from it, so the pair adds nothing the unigram finding did not already say.
// The reverse direction makes no sense to check: a unigram never becomes non-colliding because
// some pair built from it also collides, so there is nothing for a unigram finding to defer to.
function isExplainedByAWord(forms: Set<string>, collidingWordKeys: Set<string>): boolean {
  if (![...forms].every((f) => f.includes(' '))) return false
  const words = new Set([...forms].flatMap((f) => f.split(' ')))
  return [...words].some((word) => collidingWordKeys.has(keyOf(word)))
}

function britishSpellingFindings(pagePath: string, prose: string): MechanicalFinding[] {
  const findings: MechanicalFinding[] = []
  const lowered = prose.toLowerCase()
  for (const [british, american] of BRITISH_SPELLINGS) {
    if (new RegExp(`(?<![a-z])${british}(?![a-z])`).test(lowered)) {
      findings.push({
        check: 'term-variants',
        page: pagePath,
        detail: `the page writes "${british}", and the writing standard asks for "${american}"`,
      })
    }
  }
  return findings
}
