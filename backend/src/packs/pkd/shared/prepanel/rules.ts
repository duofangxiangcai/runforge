import type { GateArtifact } from './gate-artifact'
import { sentencesOf } from './prose'
import type { PrePanelRed } from './result'
import { escapeRegExp } from '../../../lib/util'

// The projection fields that may be absent. A rule declares the ones it cannot run without, and
// `runSharedChecks` turns an unmet need into a red — it is not each rule's job to remember.
export type RuleNeed = 'declaredSpecIds' | 'availableScenarios'

/**
 * One mechanical check, as a row.
 *
 * `scan` takes the projection and returns reds. It is pure and synchronous, and there is nothing
 * in this shape that could start anything — which is why "the harness spends no model call on a
 * defect code can find" is a structural property of this module rather than something a test has
 * to defend. The same reasoning as the design-system rule table in station 3's phase 0.
 */
export interface SharedRule {
  readonly id: string
  readonly needs: readonly RuleNeed[]
  readonly scan: (artifact: GateArtifact) => PrePanelRed[]
  /** Computed facts for the panel, produced whether or not `scan` found anything. */
  readonly facts?: (artifact: GateArtifact) => string[]
}

const CODE_FENCE = /```/

const SEMICOLON = /;/

// A fixed list rather than `\w+'(s|t|re|ve|ll|d|m)`: the bare pattern also matches a genuine
// possessive ("the export's behaviour"), which is not a contraction. STE's rule is about
// contractions specifically. Copied from station0/prepanel/checks.ts, whose list this is.
const CONTRACTIONS = [
  "aren't",
  "can't",
  "couldn't",
  "didn't",
  "doesn't",
  "don't",
  "hadn't",
  "hasn't",
  "haven't",
  "he'll",
  "he's",
  "here's",
  "i'll",
  "i'm",
  "i've",
  "isn't",
  "it'll",
  "it's",
  "let's",
  "mustn't",
  "shan't",
  "she'll",
  "she's",
  "shouldn't",
  "that's",
  "there's",
  "they'll",
  "they're",
  "they've",
  "wasn't",
  "we'll",
  "we're",
  "we've",
  "weren't",
  "what's",
  "who's",
  "won't",
  "wouldn't",
  "you'll",
  "you're",
  "you've",
]
const CONTRACTION = new RegExp(`\\b(${CONTRACTIONS.join('|')})\\b`, 'i')

// Inline links with an empty target, and reference-style uses. A link's target is checked for
// presence and for a matching definition — both decidable from the text alone. Whether the target
// RESOLVES on a filesystem is not: the gate reads prose that has no path context, so a rule that
// tried would red a correct link for want of a working directory.
// The link text excludes `[` as well as `]`: a match then starts at the innermost `[`, which finds
// the same links and labels while each start position scans only up to the next bracket.
const EMPTY_INLINE_LINK = /\[[^[\]]*\]\(\s*\)/
const REFERENCE_USE = /\[[^[\]]*\]\[([^\]]+)\]/g
const referenceDefinition = (label: string) =>
  new RegExp(`^\\[${escapeRegExp(label)}\\]:\\s*\\S`, 'm')

// One rule per cause, and each scans every document. `red` names the document, because a gate call
// carries four of them for station 0 and a cause with no location is a cause nobody can act on.
function perDocument(
  id: string,
  cause: string,
  says: string,
  hit: (text: string) => boolean,
): SharedRule {
  return {
    id,
    needs: [],
    scan: (artifact) =>
      artifact.documents
        .filter((document) => hit(document.text))
        .map((document) => ({ cause, detail: `${document.id}: ${says}` })),
  }
}

const danglingLink: SharedRule = {
  id: 'dangling-link',
  needs: [],
  scan: (artifact) =>
    artifact.documents.flatMap((document) => {
      const reds: PrePanelRed[] = []
      if (EMPTY_INLINE_LINK.test(document.text)) {
        reds.push({ cause: 'dangling-link', detail: `${document.id}: a link with no target` })
      }
      for (const [, label] of document.text.matchAll(REFERENCE_USE)) {
        if (!referenceDefinition(label).test(document.text)) {
          reds.push({
            cause: 'dangling-link',
            detail: `${document.id}: the link reference "${label}" has no definition`,
          })
        }
      }
      return reds
    }),
}

const duplicateSpecId: SharedRule = {
  id: 'spec-id-uniqueness',
  needs: ['declaredSpecIds'],
  scan: (artifact) => {
    const seen = new Set<string>()
    const duplicates = new Set<string>()
    for (const id of artifact.declaredSpecIds ?? []) {
      if (seen.has(id)) duplicates.add(id)
      seen.add(id)
    }
    return [...duplicates].map((id) => ({
      cause: 'duplicate-spec-id',
      detail: `${id} is declared more than once`,
    }))
  },
  facts: (artifact) => [`declared specs: ${(artifact.declaredSpecIds ?? []).length}`],
}

const unresolvedSpecId: SharedRule = {
  id: 'spec-id-resolution',
  needs: ['declaredSpecIds'],
  scan: (artifact) => {
    const declared = new Set(artifact.declaredSpecIds ?? [])
    return artifact.referencedSpecIds
      .filter((ref) => !declared.has(ref.id))
      .map((ref) => ({
        cause: 'unresolved-spec-id',
        detail: `${ref.id} is referenced and is not among the declared specs`,
      }))
  },
}

const missingScenario: SharedRule = {
  id: 'contract-scenarios',
  needs: ['availableScenarios'],
  scan: (artifact) => {
    const available = artifact.availableScenarios ?? []
    // A null name means "any scenario for this spec" — the traceability hop, where the artifact
    // names a spec and not a particular scenario.
    const exists = (ref: { specId: string; name: string | null }) =>
      available.some(
        (candidate) =>
          candidate.specId === ref.specId && (ref.name === null || candidate.name === ref.name),
      )
    return artifact.referencedScenarios
      .filter((ref) => !exists(ref))
      .map((ref) => ({
        cause: 'missing-scenario',
        detail:
          ref.name === null
            ? `${ref.specId} has no acceptance scenario`
            : `${ref.specId}: no acceptance scenario named "${ref.name}"`,
      }))
  },
}

// NOT CALIBRATED. Carried verbatim in intent from station0/prepanel/checks.ts, whose comment
// records that no source in this project fixes a sentence-length number for a spec, that 25 is a
// starting value borrowed from a general STE skill, and that the first package to run a real
// review agent over these findings should tune it against which correction-clause sentences the
// panel actually exempts. That measurement has still not been made.
const MAX_SENTENCE_WORDS = 25

const wordCount = (sentence: string): number =>
  sentence.split(/\s+/).filter((word) => word.length > 0).length

/**
 * An over-length sentence is a FACT, never a red.
 *
 * `scan` returns nothing at all — that is the point, and it is why this rule has a `facts` and an
 * empty `scan` rather than a flag somewhere deciding how to treat its output. A check is red only
 * where the finding has no legitimate variant, and a correction clause is a legitimate variant the
 * review agent judges.
 *
 * The sentences are read by the same reader as station 0's EARS check (`prose.ts`): the template's
 * structural lines and headings are not prose, and a list item is a sentence of its own, measured
 * like any other, but never glued to the next one.
 */
const sentenceLength: SharedRule = {
  id: 'sentence-length',
  needs: [],
  scan: () => [],
  facts: (artifact) =>
    artifact.documents.flatMap((document) =>
      sentencesOf(document.text)
        .filter((sentence) => wordCount(sentence) > MAX_SENTENCE_WORDS)
        .map((sentence) => `sentence-too-long ${document.id}: ${sentence}`),
    ),
}

// `template-mismatch` is NOT here (WP-38.7 fix round 1). It moved back to station 0
// (`station0/prepanel/checks.ts`): "the template" is per artifact type — station 0's specs carry
// a `Ticket:` commit trailer, station 1's plan and contract have none by their own template — so a
// single shared rule for it cannot be right for every caller. The prior version of this table
// carried it as a shared rule, and station 1's own projection then had to synthesise a `Ticket:`
// line into its documents so the rule would ever see one, which made the rule UNFAILABLE for that
// caller — worse than being wrong, because it could never catch anything, wrong or not. See
// WP-38.7's task 7 report for the full account.
export const SHARED_RULES: readonly SharedRule[] = [
  perDocument('ste-semicolon', 'semicolon', 'a semicolon', (t) => SEMICOLON.test(t)),
  perDocument('ste-contraction', 'contraction', 'a contraction', (t) => CONTRACTION.test(t)),
  perDocument('ste-code-block', 'code-block-in-spec', 'a code block', (t) => CODE_FENCE.test(t)),
  danglingLink,
  duplicateSpecId,
  unresolvedSpecId,
  missingScenario,
  sentenceLength,
]
