import type { ArtifactSet } from '../../shared/spec/artifact-set'
import { sentencesOf } from '../../shared/prepanel/prose'
import { runSharedChecks } from '../../shared/prepanel/run'
import { artifactSetToGate } from './gate-projection'
import { currentBehaviourHits, edgeCaseClaims } from './current-behaviour'
import { repositoriesWithoutSpec, type RepositoryCoverage } from './repository-coverage'

/**
 * The mechanical, pre-panel checks for `UC-S0-5`: "the harness checks the spec form before a
 * reviewer spends a model call". A model call costs real money, so every one of these runs over
 * the already-compiled `ArtifactSet` alone, pure and synchronous, before the panel is ever
 * spawned.
 *
 * Five of the seven causes below are delegated to the shared pre-panel table
 * (`../../gate/panel/prepanel/`): a spec, projected through `gate-projection.ts`'s
 * `artifactSetToGate`, is a `GateArtifact` like any other caller's, so the mechanical STE rules,
 * the dangling-link rule and the duplicate-spec-id rule all run there now rather than as a second
 * copy in this file. `template-mismatch` and `traceability-broken` stay here.
 *
 * `template-mismatch` moved back from the shared table (WP-38.7 fix round 1): "the template" is
 * per artifact type, not a repository-wide shape. Station 0's specs carry a `Ticket:` commit
 * trailer; station 1's plan and contract have none, by their own template
 * (`station1/guide/station1.guide.md`). A shared rule that reds every station-1 round regardless
 * of content is a defect, but the fix that first shipped for it — synthesising a `Ticket:` line
 * into station 1's projected documents so the shared rule always saw one — was worse: it made the
 * check UNFAILABLE for that caller, which is the exact failure this whole package exists to
 * prevent. So the check itself goes back to being per-caller, and station 0 owns its own copy
 * again, the same way it owns `traceability-broken`.
 *
 * This module implements three of the corpus's seven open questions
 * (see `docs/superpowers/specs/2026-09-08-station-0-four-artifacts-design.md`,
 * "The corpus's seven open questions"):
 *
 * 2. Only the decidable STE rules are red here: semicolons, contractions, and "a spec holds no
 *    code block, it links the documented information instead". Whether a clause is load-bearing
 *    is a judgement, and judgements belong to the review agent, not to a regex.
 * 3. An over-length sentence is never red. It is reported as a `PrePanelFinding` for the panel —
 *    the harness measures the length, the review agent judges whether a correction clause earns
 *    the sentence-length exemption. No corpus scenario asserts the behaviour either way.
 * 5. The panel judges against STE and no documentation guideline: the documentation guidelines
 *    cut what is worth documenting at all, and applied to a spec they would cut the contract. The
 *    guideline lane station 0's round runs reads the station-0 guide's spec section and names the
 *    requirement template (`station0Lanes` in `../round/station0-round.service.ts`).
 */

/** Why a pre-panel check returned the round red. Every cause here is mechanically decidable. */
export type PrePanelCause =
  | 'template-mismatch'
  | 'traceability-broken'
  | 'semicolon'
  | 'contraction'
  | 'code-block-in-spec'
  | 'dangling-link'
  | 'duplicate-spec-id'
  | 'missing-literal-pair'
  | 'no-ears-requirement'
  | 'unresolved-placeholder'
  | 'current-behaviour-in-edge-case'
  | 'repository-without-spec'

/**
 * A fact the mechanical check surfaces for the panel's judgement, never for its own:
 *
 * - `sentence-too-long`, the over-length sentence the sentence-length limit would otherwise catch,
 *   held back from `red` because whether a correction clause earns the exemption is the review
 *   agent's call (open question 3 above);
 * - `current-behaviour-outside-sources`, a word that marks a statement about how the code behaves
 *   today outside `## Sources` (`current-behaviour.ts`), which may also be a constraint the change
 *   keeps.
 *
 * `specId` is where the sentence stands: the spec's ID, or for a statement outside the specs the
 * artifact and its entry (`edge-cases.md EC-2`, `reviewer-notes.md ## Scope`).
 */
export interface PrePanelFinding {
  specId: string
  kind: 'sentence-too-long' | 'current-behaviour-outside-sources'
  sentence: string
}

export interface Station0PrePanelResult {
  passed: boolean
  red: PrePanelCause[]
  findings: PrePanelFinding[]
  /**
   * Which specs each per-spec cause was raised for, in spec order. `repository-without-spec` names
   * the repositories instead, which no spec names. A round with ten specs returned
   * as "missing-literal-pair" alone leaves the next attempt to find the one it is about. The shared
   * causes are not per spec here and have no entry. `current-behaviour-in-edge-case` names the
   * edge-case entries instead, which are where it stands.
   */
  specIds: Partial<Record<PrePanelCause, string[]>>
}

// The shared table owns the three mechanical STE causes this file used to own itself, plus the two
// structural ones the controller ruling added, all under the SAME cause strings — that is what
// keeps uc-s0-5.spec.ts asserting the same values without being edited.
//
// `template-mismatch` and `traceability-broken` are not in this list: the ticket trailer and the
// spec-to-scenario hop are both station 0's own template shape, which the shared table does not —
// and, for the ticket trailer, must not — carry a rule for. See the class comment above.
const SHARED_CAUSES: readonly PrePanelCause[] = [
  'semicolon',
  'contraction',
  'code-block-in-spec',
  'dangling-link',
  'duplicate-spec-id',
]

const isSharedCause = (cause: string): cause is PrePanelCause =>
  (SHARED_CAUSES as readonly string[]).includes(cause)

// `template-mismatch`'s scope: the commit-trailer line only, as in this file's pre-shared-table form
// (`5d259c4f`), whose comment says why the scope stays narrow to the trailer and nothing past it.
// The regex itself has changed since: the value has to stand on the line itself, because `\s` would
// run across the line break and take the next line as the value of an empty `Ticket:`.
const TICKET_LINE = /^Ticket:[ \t]*\S+/m

// A blank literal is no literal: `# literal-expected:` with nothing after it parses to '' and tells a
// later station nothing it could check.
const isLiteral = (value: string | null): boolean => value !== null && value.trim() !== ''

// A template placeholder such as `<max>`. `Scenario Outline` and `Examples` are not parsed (compile
// needs `Scenario:`), so a placeholder is never substituted by anything. Quoted text in a step is a
// value, not a template, so `"<app-address>"` passes; an unquoted tag or component name in a step
// such as `the <app-address> component` is read as a placeholder, which the guide tells the agent
// to quote. A literal value is red only when it is nothing but a placeholder, so `<b>bold</b>` as
// an expected HTML value passes.
const PLACEHOLDER = /<[A-Za-z_][\w -]*>/
const QUOTED = /"[^"]*"|'[^']*'|`[^`]*`/g
const WHOLE_PLACEHOLDER = /^\s*<[A-Za-z_][\w -]*>\s*$/

const hasPlaceholder = (a: ArtifactSet['acceptance'][number]): boolean =>
  a.steps.some((step) => PLACEHOLDER.test(step.replace(QUOTED, ''))) ||
  [a.literalInput, a.literalExpected].some((value) => WHOLE_PLACEHOLDER.test(value ?? ''))

const carriesLiteralPair = (a: ArtifactSet['acceptance'][number]): boolean =>
  isLiteral(a.literalInput) && isLiteral(a.literalExpected)

// The six EARS patterns of the requirement template, as sentence shapes. Ubiquitous is the first;
// state-driven, event-driven, optional feature and complex share the second (a `While`, `When` or
// `Where` clause, optionally a second `when` clause, then the system and `shall`); unwanted
// behaviour is the third and needs its `then`. A clause runs up to the first `, the` that the rest
// of the pattern accepts, not up to the first comma, so "1,000 EUR" or "CSV, XLSX or PDF" inside a
// trigger does not end it. The system has to be named with `the`, which is what keeps "When the user
// exports, it shall ..." out: it names no system.
//
// This is a soft lower bound and nothing more: it asks that one sentence has the SHAPE of an EARS
// requirement. "The reviewer notes say shall is missing." has that shape and passes. Whether each
// requirement is one, and whether the spec states all of them, is the reviewer's judgement.
const EARS_SENTENCE: readonly RegExp[] = [
  /^The\s.+?\bshall\s+\S/,
  /^(?:While|When|Where)\s.+?,\s+(?:[Ww]hen\s.+?,\s+)?the\s.+?\bshall\s+\S/,
  /^If\s.+?,\s+then\s+the\s.+?\bshall\s+\S/,
]

// An ID label in front of a requirement, so prose and reviewers can name it: `R1:`, `REQ-12:`,
// `` `R5`: `` or `[R3]`. It has to carry a digit and end in a colon, or sit in brackets, so an
// ordinary opening word ("Note: ...") is not taken for one.
// The two label shapes: `[R3]` (colon optional), and `R1:` / `REQ-12:` / `` `R5`: ``.
const BRACKET_LABEL = /\[[^\]\s]*\d[^\]\s]*\]:?/
const WORD_LABEL = /`?[A-Za-z][\w.-]*\d[\w.-]*`?:/
const REQUIREMENT_LABEL = new RegExp(
  String.raw`^(?:${BRACKET_LABEL.source}|${WORD_LABEL.source})\s+`,
)
// A label is one token of at most 40 characters. The label pattern backtracks over its token, so on
// a long run of one token it would cost quadratic time; tried only on a short first token, it cannot.
const LABEL_CANDIDATE = /^\S{1,40}\s/

// The EARS patterns backtrack over every comma of a trigger clause, so a very long sentence costs
// quadratic time, synchronously in the backend's event loop. A requirement is a sentence of about 25
// words (the sentence-length fact in `../../gate/panel/prepanel/rules.ts`), so a sentence past 1,000
// characters is not read as one.
const MAX_REQUIREMENT_CHARS = 1_000

const withoutLabel = (sentence: string): string =>
  LABEL_CANDIDATE.test(sentence) ? sentence.replace(REQUIREMENT_LABEL, '') : sentence

const statesEarsRequirement = (body: string): boolean =>
  sentencesOf(body)
    .filter((sentence) => sentence.length <= MAX_REQUIREMENT_CHARS)
    .map(withoutLabel)
    .some((sentence) => EARS_SENTENCE.some((pattern) => pattern.test(sentence)))

/**
 * Runs every mechanical pre-panel check over a compiled `ArtifactSet`, pure and synchronous. Red
 * is only the decidable half (open question 2); an over-length sentence is a finding, never red
 * (open question 3). `passed` reads `red` alone — a finding never turns the round red.
 *
 * With `repositories` (the attempt's `repositories.json` and the home), every proposed repository
 * besides the home needs a spec that names it (`repository-coverage.ts`).
 */
export function prePanelCheck(
  set: ArtifactSet,
  repositories?: RepositoryCoverage,
): Station0PrePanelResult {
  const shared = runSharedChecks(artifactSetToGate(set))
  const red = new Set<PrePanelCause>()
  for (const entry of shared.red) {
    // An unrunnable shared check cannot occur for station 0 — its projection has no null field —
    // and neither can `unresolved-spec-id` or `missing-scenario`, since the projection references
    // no spec and no scenario. None of the three is reachable, but a cause silently discarded here
    // would be a red that vanished, so an unmapped cause is a thrown error, not a dropped one.
    if (isSharedCause(entry.cause)) red.add(entry.cause)
    else throw new Error(`station 0 pre-panel: unmapped shared cause ${entry.cause}`)
  }

  const findings: PrePanelFinding[] = []
  const specIds: Partial<Record<PrePanelCause, string[]>> = {}
  const redFor = (cause: PrePanelCause, specId: string) => {
    red.add(cause)
    specIds[cause] = [...(specIds[cause] ?? []), specId]
  }
  for (const spec of set.specs) {
    for (const cause of specRedCauses(spec, set)) redFor(cause, spec.id)
    // Only the shared table's over-length facts are findings about a spec. Its other fact, the
    // `declared specs: <n>` count, is about the whole set, which the panel reads in full anyway.
    // The prefix is the string `sentenceLength` writes (`../../gate/panel/prepanel/rules.ts`), and
    // uc-s0-5.spec.ts asserts the finding it yields, so a change to that format goes red there.
    findings.push(...sentenceTooLongFindings(spec.id, shared.facts))
  }

  // A statement about how the code behaves today belongs under `## Sources` and nowhere else. In an
  // edge case the guide forbids it outright, so a claim there is red; every other marker is handed
  // to the reviewers (`current-behaviour.ts`).
  for (const entry of edgeCaseClaims(set)) redFor('current-behaviour-in-edge-case', entry)
  for (const hit of currentBehaviourHits(set)) {
    findings.push({
      specId: hit.where,
      kind: 'current-behaviour-outside-sources',
      sentence: hit.sentence,
    })
  }

  if (repositories !== undefined) {
    const uncovered = repositoriesWithoutSpec(set.specs, repositories.proposed, repositories.home)
    for (const repo of uncovered) redFor('repository-without-spec', repo)
  }

  return { passed: red.size === 0, red: [...red], findings, specIds }
}

// The red causes of one spec, in the order its checks run.
function specRedCauses(spec: ArtifactSet['specs'][number], set: ArtifactSet): PrePanelCause[] {
  const causes: PrePanelCause[] = []
  // The commit trailer, station 0's own template shape again as of this fix round — see the
  // class comment above for why it left, and came back to, this file rather than the shared
  // table.
  if (!TICKET_LINE.test(spec.body)) causes.push('template-mismatch')

  // The requirement template's EARS half: at least one requirement sentence in one of its
  // patterns. The station keeps its own ID and `Ticket:` line instead of the template's ID form
  // and commit trailer, a declared deviation (see the addendum of
  // docs/superpowers/specs/2026-09-08-station-0-four-artifacts-design.md).
  if (!statesEarsRequirement(spec.body)) causes.push('no-ears-requirement')

  // One hop of the traceability chain: spec ID -> acceptance scenario. The other named hop, the
  // commit trailer, is `template-mismatch` above — see uc-s0-5.spec.ts's traceability claim,
  // which exercises this hop only.
  if (!set.acceptance.some((a) => a.specId === spec.id)) causes.push('traceability-broken')

  // One literal input plus its expected value per spec ID, on ONE scenario of that spec: the pair
  // is what station 3's phase 1 writes its test against, and a pair split across two scenarios
  // names no input for the value it expects. Per spec ID and not per use-case entry, which is the
  // corpus's 2026-09-22 ruling on UC-S0-2 (no entry-to-scenario link exists to check against).
  if (!set.acceptance.some((a) => a.specId === spec.id && carriesLiteralPair(a))) {
    causes.push('missing-literal-pair')
  }

  // A step or literal value that still reads `<max>` names no value for station 3 to test against.
  if (set.acceptance.some((a) => a.specId === spec.id && hasPlaceholder(a))) {
    causes.push('unresolved-placeholder')
  }
  return causes
}

function sentenceTooLongFindings(specId: string, facts: readonly string[]): PrePanelFinding[] {
  const prefix = `sentence-too-long ${specId}: `
  return facts
    .filter((fact) => fact.startsWith(prefix))
    .map((fact) => ({
      specId,
      kind: 'sentence-too-long' as const,
      sentence: fact.slice(prefix.length),
    }))
}
