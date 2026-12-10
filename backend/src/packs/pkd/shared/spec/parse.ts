import type {
  AcceptanceScenario,
  CompileResult,
  Spec,
  UseCaseEntry,
  WorkspaceFile,
} from './artifact-set'
import { artifactKindOf, specHeadingOf, type ArtifactKind } from './artifact-kind'
import { sha256Hex } from '../../../lib/util'

// Re-exported from their definitions in artifact-kind.ts: station 1 has always found them here.
export { firstHeadingLine, SPEC_ID } from './artifact-kind'

// The value has to stand on the line itself: `\s` would run across the line break and take the next
// line's number as the value of an empty `Version:`. Station 1's plan and contract read it too.
export const VERSION_LINE = /^Version:[ \t]*(\d+)[ \t]*\r?$/m

/**
 * The marker of a spec proposed in answer to the agent's own level 4 question, `<n>` being that
 * question's position among the attempt's `ESCALATION` lines. On its own line, like the version.
 */
export const PROPOSED_LINE = /^Proposed:[ \t]*pending ESCALATION[ \t]+(\d+)[ \t]*\r?$/m

// Which file is which artifact is decided in artifact-kind.ts, the one definition the station's
// `artifacts` gate enforces as its allowlist too. The design record's table makes a spec "any `*.md`
// whose first heading is a spec ID": the heading is what makes a file a spec, not where it sits.
const isKind =
  (kind: ArtifactKind) =>
  (f: WorkspaceFile): boolean =>
    artifactKindOf(f) === kind
const isSpecFile = isKind('spec')
const isFeatureFile = isKind('acceptance')
const isUseCaseListFile = isKind('use-case-list')
const isEdgeCaseListFile = isKind('edge-case-list')
const isReviewerNotesFile = isKind('reviewer-notes')

/**
 * The hash answers "did the spec text change between rounds", so it is taken over the body with
 * its version line excluded — otherwise every version raise would look like a text change and the
 * version invariant a later task builds on this hash becomes useless.
 *
 * Both normalisations are deliberate. Only the FIRST `Version:` line is removed: that is the one
 * `parseSpec` reads, and a second such line further down is body text like any other, so editing
 * it is a text change. Runs of three or more line breaks collapse to one blank line, because
 * removing the version line leaves a gap whose size depends on how the blank lines around it were
 * written; the price is that an edit adding or removing only blank lines does not count as a text
 * change, which no reader of the spec could tell apart either. Changing either rule changes every
 * stored hash, and the next round would then read every spec as edited.
 */
export function bodyHashOf(body: string): string {
  const withoutVersionLine = body
    .replace(VERSION_LINE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return sha256Hex(withoutVersionLine)
}

/** Parses one spec markdown file into a `Spec`, or `null` when it does not parse. */
function parseSpec(file: WorkspaceFile): Spec | null {
  const heading = specHeadingOf(file.content)
  if (heading === null) return null
  const { id } = heading

  const version = VERSION_LINE.exec(file.content)
  if (!version) return null

  const body = file.content.slice(heading.end).trim()
  const proposed = PROPOSED_LINE.exec(body)
  return {
    id,
    version: Number(version[1]),
    body,
    bodyHash: bodyHashOf(body),
    ...(proposed === null ? {} : { proposedFor: Number(proposed[1]) }),
  }
}

const STEP_LINE = /^(Given|When|Then|And|But)\b/
const FEATURE_HEAD = /^Feature:/
const SCENARIO_HEAD = /^Scenario:/
const LITERAL_INPUT_HEAD = /^#\s*literal-input:/
const LITERAL_EXPECTED_HEAD = /^#\s*literal-expected:/
/** What `.` in a regex without the `s` flag refuses to match. */
const LINE_TERMINATOR = /[\n\r\u2028\u2029]/

/**
 * Matches `head` at the start of `line` and returns the match plus the text after it with its
 * leading whitespace dropped, or null when `head` does not match or that text holds a line
 * terminator. Same result as appending `\s*(.*)$` to `head`, without the backtracking that tail has
 * on long whitespace runs (the input is agent-written workspace content).
 */
function headAndRest(line: string, head: RegExp): { head: RegExpExecArray; rest: string } | null {
  const match = head.exec(line)
  if (!match) return null
  const rest = line.slice(match[0].length).trimStart()
  return LINE_TERMINATOR.test(rest) ? null : { head: match, rest }
}

/** `head` followed by non-empty text on a trimmed line, or null (the old `head\s*(.+?)\s*$`). */
function labelAfter(line: string, head: RegExp): string | null {
  const rest = headAndRest(line, head)?.rest
  if (!rest) return null
  return rest
}

/** Parses one `.feature` file into every `AcceptanceScenario` it holds. */
function parseFeature(file: WorkspaceFile): AcceptanceScenario[] {
  let specId = ''
  const scenarios: AcceptanceScenario[] = []
  let current: AcceptanceScenario | null = null

  for (const rawLine of file.content.split('\n')) {
    const line = rawLine.trim()

    const feature = labelAfter(line, FEATURE_HEAD)
    if (feature !== null) {
      specId = feature
      continue
    }

    const scenario = labelAfter(line, SCENARIO_HEAD)
    if (scenario !== null) {
      current = { specId, name: scenario, steps: [], literalInput: null, literalExpected: null }
      scenarios.push(current)
      continue
    }

    if (!current) continue

    if (STEP_LINE.test(line)) {
      current.steps.push(line)
      continue
    }

    const literalInput = headAndRest(line, LITERAL_INPUT_HEAD)
    if (literalInput) {
      current.literalInput = literalInput.rest
      continue
    }

    const literalExpected = headAndRest(line, LITERAL_EXPECTED_HEAD)
    if (literalExpected) current.literalExpected = literalExpected.rest
  }

  return scenarios
}

const LIST_ENTRY_HEAD = /^-\s*([A-Za-z0-9][A-Za-z0-9_.-]*):/

/**
 * Parses a use-case or edge-case list file into its addressable entries. Anything not shaped as a
 * `- id: text` list item — prose included — yields no entry: the folded-list rule reads off the
 * entry count rather than inspecting the text (see `compile`).
 */
function parseListFile(file: WorkspaceFile): UseCaseEntry[] {
  const entries: UseCaseEntry[] = []
  for (const rawLine of file.content.split('\n')) {
    const match = headAndRest(rawLine.trim(), LIST_ENTRY_HEAD)
    if (match?.rest) entries.push({ id: match.head[1], text: match.rest.trim() })
  }
  return entries
}

/**
 * Turns the agent's workspace files into the four artifacts, or a named failure. Pure: no I/O, no
 * clock, nothing but the files it is given.
 *
 * The folded-list rule needs no separate checker: the use-case list is its own artifact of
 * addressable entries, so a list written inside spec prose parses to zero entries here, and zero
 * entries alongside a non-empty spec set is `use-case-list-folded-into-prose`.
 */
export function compile(files: WorkspaceFile[]): CompileResult {
  const specFiles = files.filter(isSpecFile)
  if (specFiles.length === 0) return { ok: false, cause: 'no-specs' }

  const specs: Spec[] = []
  for (const file of specFiles) {
    const spec = parseSpec(file)
    if (!spec) return { ok: false, cause: 'unparseable-spec' }
    specs.push(spec)
  }

  const acceptance = files.filter(isFeatureFile).flatMap(parseFeature)
  const useCases = files.filter(isUseCaseListFile).flatMap(parseListFile)
  const edgeCases = files.filter(isEdgeCaseListFile).flatMap(parseListFile)
  const reviewerNotes = files
    .filter(isReviewerNotesFile)
    .map((f) => f.content.trim())
    .filter((text) => text !== '')
    .join('\n\n')

  if (useCases.length === 0) return { ok: false, cause: 'use-case-list-folded-into-prose' }

  if (acceptance.length === 0 || edgeCases.length === 0 || reviewerNotes === '') {
    return { ok: false, cause: 'missing-artifact' }
  }

  return { ok: true, set: { specs, acceptance, useCases, edgeCases, reviewerNotes } }
}
