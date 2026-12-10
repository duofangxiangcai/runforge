import { proseOf } from './prose'
import { NOMINALIZATIONS, PHRASAL_VERBS, type PhrasalVerb } from './word-lists'
import type { CorpusPage, MechanicalFinding } from '../write-shapes'

// Two of the writing standard's self-lint rules: "Any passive voice with a known actor? Make it
// active." and "Any -ing main verb, nominalization, or phrasal verb? Replace with a plain verb."
//
// The second rule is checked for TWO of its three parts, and the third is not checked at all. The
// nominalization and the phrasal verb are matched against closed lists. The "-ing" main verb is
// left out: a pattern cannot tell "the parser is reading the file" from "reading the file is slow"
// or "the reading of the file", so a check would flag every page and teach its reader that the
// findings are noise. That gap is recorded in the corpus as an open question of `UC-DOCGL-4`.
//
// WITH A KNOWN ACTOR is the load-bearing half of the first rule, and it is what makes the check
// decidable at all. "The file is read at startup" names nobody to promote to the subject, so there
// is no active sentence to rewrite it into and a finding would be an instruction the author cannot
// follow. "The file is read BY THE PARSER" names one. So the check is the `by` clause, not the
// passive: a passive with no actor is out of scope by the rule's own wording rather than by a
// tolerance this check chose.
//
// Nominalizations are matched as fixed phrases from `word-lists.ts`. A `-tion` suffix rule would
// report "the documentation" and "one iteration" on every page in the corpus, which is the
// open-world failure `UC-DOCGL-5` refuses for terms, arriving by a different route. Phrasal verbs
// are matched the same way, as whole words from `word-lists.ts`, for the same reason: "a verb and a
// particle" is every "look at" and "rely on" in the corpus.

// `by` also introduces idiomatic adverbials that name no actor at all: "enabled by default",
// "written by hand", "introduced by mistake". "Default" did not enable anything, so these read
// exactly like an actor to a naive `by`-match while being the "no actor" case the rule's own
// wording exempts — the same reason "at startup" is exempt, arriving through the one preposition
// this check hangs its match on instead. The list is deliberately kept here rather than in
// `word-lists.ts`: it is not a vocabulary the standard names on its own, it is this regex's
// definition of which `by`-objects are NOT actors, and it has no meaning to a reader who does not
// already have `PASSIVE_WITH_ACTOR` in front of them. Splitting it out would leave two files that
// have to be read together to understand either. Closed for the same reason `word-lists.ts`'s
// lists are closed: this set of adverbial-by idioms is small and fixed, unlike the set of nouns
// that can be a real actor.

// `be` in any form, a past participle, then `by`. The participle is matched loosely (`-ed` or one
// of the common irregulars) because a wrong participle produces a sentence that does not end in
// `by` anyway, and the `by` is what the match hangs on. The negative lookahead sits right after
// `by\s+`, before the optional article, because the exempted words above never take one ("by the
// default" is not idiomatic) — so checking there is exactly the `by`-slot the actor itself would
// occupy. The actor itself is `[a-z]+`, the whole word rather than its first letter: the finding
// quotes the match back to the author as the text to rewrite, and a truncated actor ("by the p")
// is not that text.
// One pattern per phrasal verb: any listed form of the verb, then the particle, both as whole words.
// Built once at load, because the list is fixed and the check runs on every drafted page.
const PHRASAL_PATTERNS: readonly { entry: PhrasalVerb; pattern: RegExp }[] = PHRASAL_VERBS.map(
  (entry) => {
    const particle = entry.particle.replaceAll(' ', String.raw`\s+`)
    return { entry, pattern: new RegExp(`\\b(?:${entry.forms.join('|')})\\s+${particle}\\b`, 'gi') }
  },
)

// Built from its word lists so each list reads on its own; the alternation order is the list order.
const PASSIVE_AUXILIARIES = ['is', 'are', 'was', 'were', 'be', 'been', 'being']
const PARTICIPLES = [
  '[a-z]+ed',
  'read',
  'written',
  'given',
  'taken',
  'made',
  'done',
  'seen',
  'known',
  'shown',
  'held',
  'kept',
  'sent',
  'built',
  'drawn',
]
const NOT_AN_ACTOR = [
  'default',
  'design',
  'hand',
  'mistake',
  'accident',
  'chance',
  'name',
  'contrast',
  'comparison',
  'definition',
  'convention',
  'necessity',
  'itself',
  'themselves',
  'then',
  'now',
  'far',
]
const PASSIVE_WITH_ACTOR = new RegExp(
  String.raw`\b(?:${PASSIVE_AUXILIARIES.join('|')})\s+(?:${PARTICIPLES.join('|')})\s+by\s+` +
    String.raw`(?!(?:${NOT_AN_ACTOR.join('|')})\b)(?:the\s+|a\s+|an\s+)?[a-z]+`,
  'gi',
)

/**
 * Flags every drafted page that writes a passive-voice sentence naming its own actor, or that uses
 * one of the fixed nominalization phrases or phrasal verbs in place of a plain verb.
 *
 * Pure: reads only the page's prose (via `proseOf`, so fenced/inline code and link targets are
 * never matched) and the closed `NOMINALIZATIONS` and `PHRASAL_VERBS` lists. No store, no I/O.
 *
 * Order: drafted page order, and within one page, every passive-with-actor match, then every
 * nominalization, then every phrasal verb in list order and, within one entry, in prose order.
 */
export function checkSteVoice(drafted: CorpusPage[]): MechanicalFinding[] {
  const findings: MechanicalFinding[] = []

  for (const page of drafted) {
    const prose = proseOf(page.content)
    const flag = (detail: string): void => {
      findings.push({ check: 'ste-voice', page: page.path, detail })
    }

    for (const match of prose.matchAll(PASSIVE_WITH_ACTOR)) {
      flag(
        `the page writes "${match[0].trim()}" in the passive voice while naming the actor; ` +
          'put the actor first and use a plain verb',
      )
    }

    const lowered = prose.toLowerCase()
    for (const phrase of NOMINALIZATIONS) {
      if (lowered.includes(phrase)) {
        flag(`the page writes "${phrase}" where a plain verb says the same thing in one word`)
      }
    }

    for (const { entry, pattern } of PHRASAL_PATTERNS) {
      for (const match of prose.matchAll(pattern)) {
        const written = match[0].replaceAll(/\s+/g, ' ')
        flag(`the page writes the phrasal verb "${written}" where "${entry.plain}" says it plainly`)
      }
    }
  }

  return findings
}
