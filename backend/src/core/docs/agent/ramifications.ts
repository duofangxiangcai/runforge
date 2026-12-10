import type { DocLocation } from './locations'
import { parseFencedJson } from '../../util/fenced-json'
import { sha256Hex } from '../../util/sha256'

// The report of `UC-DOCAG-5`, and the two-call shape that makes its order a fact rather than a
// habit.
//
// **The report is what the first call of a removal returns, instead of a draft.** No chain is
// opened and no draft is formed until a second call names the report by its id. So "the report is
// emitted before the removal happens" is not something a spy on call order inside one method
// checks: a removal that reached a person without a report is a removal whose first call never
// happened, and there is no route from here to a draft without the value `removalStep` hands out.
//
// Two limits of that, stated here because the code cannot say them: the id proves that the report
// was RECEIVED and never that it was read, and the raw authorize route of the write gate bypasses
// this gate entirely, where only the forced class of `WP-39.6` still stands.

// One cost, on one location. A pair rather than a sentence, because a cost with no place is a cost
// nobody can act on: the person reading the report wants to know WHICH page they lose the 02:00
// rule from, and `UC-DOCAG-8`'s grader joins a consequence to a location on exactly this field.
export interface RemovalConsequence {
  // The page path for a wiki page, the document id for a location in another store, and the empty
  // string for the two answers below, which belong to the report as a whole and to no location.
  path: string
  cost: string
}

export interface RamificationsReport {
  // The sha256 over `rendered`. Over the rendered report and not over the answer of the model,
  // because the id has to name WHAT THE PERSON SAW: the same answer rendered over a different set
  // of locations is a different report, and an acknowledgement of the older one then fails to
  // unlock the removal, which is the direction that fails closed.
  id: string
  topic: string
  locations: DocLocation[]
  consequences: RemovalConsequence[]
  rendered: string
}

export const UNREADABLE_COST_CONSEQUENCE =
  'the cost of this removal could not be read: the reporting run answered in a form this harness ' +
  'cannot interpret, so no consequence was established. This is not a finding that the removal ' +
  'costs nothing.'

export const NO_COST_NAMED_CONSEQUENCE =
  'the reporting run named no consequence at all. An empty answer is not a finding that the ' +
  'removal costs nothing, so decide from the locations above rather than from this line.'

interface CostAnswer {
  consequences: unknown
}

// One entry of the answer, or `null` for an entry that is not a consequence. The COST is what makes
// an entry one: an entry that names a path and nothing else says that a location exists, which the
// report already knows. A missing path is kept as the empty string rather than dropped, because a
// cost that names no place is still a cost a person has to read.
function consequenceOf(entry: unknown): RemovalConsequence | null {
  if (entry === null || typeof entry !== 'object') return null
  const { path, cost } = entry as { path?: unknown; cost?: unknown }
  if (typeof cost !== 'string' || cost.trim() === '') return null
  return { path: typeof path === 'string' ? path.trim() : '', cost: cost.trim() }
}

// The two empty answers are told apart on purpose. An unreadable answer means nobody looked; an
// empty list means somebody looked and named nothing. Both are reported AS a consequence rather
// than as an empty list, because a report whose cost section is empty reads as "this removal costs
// nothing", and that is the one sentence this report must never say by accident. Both carry an
// empty path, because neither of them is about one location.
function consequencesOf(raw: string): RemovalConsequence[] {
  const parsed = parseFencedJson(raw)
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !Array.isArray((parsed as CostAnswer).consequences)
  ) {
    return [{ path: '', cost: UNREADABLE_COST_CONSEQUENCE }]
  }
  const listed = ((parsed as CostAnswer).consequences as unknown[])
    .map(consequenceOf)
    .filter((consequence): consequence is RemovalConsequence => consequence !== null)
  return listed.length === 0 ? [{ path: '', cost: NO_COST_NAMED_CONSEQUENCE }] : listed
}

const whereOf = (location: DocLocation): string =>
  location.page === undefined
    ? location.documentId
    : `${location.documentId} (${location.page.wiki}, layer ${location.page.layer})`

// The report as the person reads it, and the exact bytes the id is taken over. A consequence is
// printed under the location it names, so the two halves join up on the page; the two answers that
// belong to no location carry an empty path and are printed without one.
function renderReport(
  topic: string,
  locations: DocLocation[],
  consequences: RemovalConsequence[],
): string {
  return [
    `Removing: ${topic}`,
    '',
    'Every location that holds it:',
    ...(locations.length === 0
      ? ['- (no location holds it)']
      : locations.map((location) => `- ${whereOf(location)}`)),
    '',
    'What losing it costs:',
    ...consequences.map((consequence) =>
      consequence.path === ''
        ? `- ${consequence.cost}`
        : `- ${consequence.path}: ${consequence.cost}`,
    ),
    '',
  ].join('\n')
}

// One field, so there is nothing to separate and no ambiguity to prefix away: the whole rendered
// report is the material. `draft.ts` length-prefixes because it hashes three fields.
export function reportIdOf(rendered: string): string {
  return sha256Hex(rendered)
}

export function readRamifications(input: {
  topic: string
  locations: readonly DocLocation[]
  raw: string
}): RamificationsReport {
  const consequences = consequencesOf(input.raw)
  // Copied, so the report cannot change under a caller that keeps editing the list it handed over.
  // The id was taken over these locations, and content that no longer matches its own hash is what
  // the id exists to make impossible.
  const locations = input.locations.map((location) => ({ ...location }))
  const rendered = renderReport(input.topic, locations, consequences)
  return { id: reportIdOf(rendered), topic: input.topic, locations, consequences, rendered }
}

// The key of the acknowledgement, a module-private symbol. It is never exported, so no other module
// can write it, and `AcknowledgedRemoval` is therefore a type only this file can produce a value
// of. That is the whole mechanism behind "the draft route is unreachable without the report": the
// service route that opens the chain takes this type, and a caller who never received the report
// cannot name the id, so `removalStep` never mints one for them.
//
// It lives for one call and is never stored. A symbol key survives neither `structuredClone` nor
// JSON, which is the right property here: an acknowledgement is not a credential to keep.
const ACKNOWLEDGED: unique symbol = Symbol('AcknowledgedRemoval')

export interface AcknowledgedRemoval {
  readonly [ACKNOWLEDGED]: true
  readonly report: RamificationsReport
}

export type RemovalStep =
  | { kind: 'report'; report: RamificationsReport }
  | { kind: 'acknowledged'; removal: AcknowledgedRemoval }

/**
 * Which of the two calls of a removal this is.
 *
 * A mismatched id is not an error and is not a third kind: an id that names another report leaves
 * the person in exactly the situation of somebody who has seen nothing, namely that nobody has read
 * THIS report, so the answer is the first call again. Making it an error would tempt a caller to
 * treat it as a transient fault and retry past it.
 */
export function removalStep(report: RamificationsReport, acknowledgedReport?: string): RemovalStep {
  if (acknowledgedReport !== report.id) return { kind: 'report', report }
  return { kind: 'acknowledged', removal: { [ACKNOWLEDGED]: true, report } }
}
