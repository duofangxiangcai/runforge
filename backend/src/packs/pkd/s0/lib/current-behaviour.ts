import type { ArtifactSet } from '../../shared/spec/artifact-set'
import { sentencesOf } from '../../shared/prepanel/prose'
import { markdownSection } from '../../shared/markdown-section'

/**
 * Statements about how the repository behaves today, outside `## Sources`: the guide puts every
 * such statement under that heading and nowhere else, and twice an agent wrote one into an edge
 * case anyway (the 2026-10-14 live run of ticket 119, JobRun 14, round 1, and JobRun 12 before it).
 * Each time the panel returned the round. A rule only the panel enforces costs a round per breach,
 * and this one leaves words behind that a scan can find.
 *
 * Two strengths, because the words alone do not tell a claim about the code from a case or a
 * requirement. "Already resolved" describes the input, "must still reach the user" states what the
 * specs require, and both are allowed. A marker standing right before a verb the code would do
 * ("already blocks", "currently reads") or "existing ... validates" is a claim about the code.
 */

/** A marker word, wherever it stands: worth a reviewer's look. */
const MARKER =
  /\b(?:already|currently|today|still)\b|\bexisting\b[^.,;]{0,60}?\b(?:blocks?|reads?|validates?)\b/i

// A marker followed, within three words of the same clause, by a present-tense verb of the code: a
// claim about how the code behaves now. `still` is left out: in an edge case it nearly always states
// what must go on holding, which is a requirement.
const CODE_VERB =
  '(?:blocks|reads|validates|rejects|returns|sends|shows|displays|uses|calls|handles|derives|' +
  'fills|disables|enables|resolves|stores|writes|checks|prevents|requires|accepts|submits)'
// Up to three words, none of them ending a clause: "a street that was already resolved, the form
// shows ..." puts the marker in one clause and the verb in the next, and describes the input.
const SAME_CLAUSE_WORDS = '(?:\\s+[^\\s.,;:]+){0,3}?'
// Two shapes describe the input, not the code: a person who already does something ("a customer
// who already uses a forwarding address"), and the day an input was made ("an order placed today
// returns ..."), where `today` follows a participle.
const CLAIM = new RegExp(
  `(?<!\\bwho\\s+)\\b(?:already|currently)\\b${SAME_CLAUSE_WORDS}\\s+${CODE_VERB}\\b|` +
    `(?<!\\b\\w+ed\\s+)\\btoday\\b${SAME_CLAUSE_WORDS}\\s+${CODE_VERB}\\b|` +
    `\\bexisting\\b[^.,;]{0,60}?\\b(?:blocks|reads|validates)\\b`,
  'i',
)

/** Where a marker was found, as the finding names it, and the sentence. */
export interface CurrentBehaviourHit {
  where: string
  sentence: string
}

/** The edge cases that claim how the code behaves today: red, the guide forbids it there outright. */
export function edgeCaseClaims(set: ArtifactSet): string[] {
  return set.edgeCases.filter((e) => CLAIM.test(e.text)).map((e) => e.id)
}

/**
 * Every other marker outside `## Sources`, for the reviewers: a spec body, an edge case that is not
 * red, and the `## Scope` section of the reviewer notes. Never red, since a spec may name a
 * constraint the change keeps, and a marker cannot tell that from a claim.
 */
export function currentBehaviourHits(set: ArtifactSet): CurrentBehaviourHit[] {
  const hits: CurrentBehaviourHit[] = []
  for (const spec of set.specs) hits.push(...markedSentences(spec.body, spec.id))
  for (const entry of set.edgeCases) {
    if (MARKER.test(entry.text) && !CLAIM.test(entry.text)) {
      hits.push({ where: `edge-cases.md ${entry.id}`, sentence: entry.text })
    }
  }
  const scope = markdownSection(set.reviewerNotes, '## Scope')
  if (scope !== null) hits.push(...markedSentences(scope, 'reviewer-notes.md ## Scope'))
  return hits
}

/** The sentences of `text` that carry a marker, each named `where`. */
function markedSentences(text: string, where: string): CurrentBehaviourHit[] {
  return sentencesOf(text)
    .filter((sentence) => MARKER.test(sentence))
    .map((sentence) => ({ where, sentence }))
}
