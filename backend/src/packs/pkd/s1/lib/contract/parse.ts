import {
  EMPTY_CONTRACT,
  type ContractArtifact,
  type DeferredSpec,
  type ModuleEntry,
  type WorkOrderGroup,
  type SpecRef,
} from './contract-artifact'
// A spec id is station 0's shape, not this unit's: importing it rather than re-declaring it is the
// same reasoning `station1/prepanel/checks.ts` gives for doing the same thing — a local copy is a
// second place that has to be kept in step by hand, and a drift there is invisible until somebody
// remembers to look.
// The `Version:` line is read with station 0's pattern for the same reason.
import { SPEC_ID, VERSION_LINE } from '../../../shared/spec/parse'
import type { WorkspaceFile } from '../../../shared/spec/artifact-set'
import { interfacesOf } from './interfaces'

// `[ \t]`, never `\s`, in every pattern below — and for the reason `TABLE_ROW`'s own comment states
// a few lines down. `\s` matches `\n`, so `/^#\s+CONTRACT-(\S+)\s*$/m` read `#\nCONTRACT-WO-1` as a
// contract declaration: the `#` on one line and the token on the next, joined across the newline by
// the very character class that was supposed to separate them. The same hole sat in `Version:` and
// `Cut from:`, where `Version:\n2` yielded version 2 from a line that carries no number at all. This
// file's own comment already called that shape "a previous bug in this station" while four sibling
// patterns were still open to it.
const CONTRACT_HEADING = /^#[ \t]+CONTRACT-(\S+)[ \t]*$/
const CUT_FROM_LINE = /^Cut from:[ \t]*PLAN-(\S+)[ \t]+v(\d+)[ \t]*$/m

/**
 * The declaration heading has to be the file's FIRST non-blank line — not merely its first level-1
 * heading.
 *
 * The weaker test is what this file used to run, and its own comment on `isContractFile` claimed a
 * guarantee it did not deliver: a `.md` whose headings are all `##` still had no level-1 heading of
 * its own, so a `# CONTRACT-…` line inside a fenced example anywhere further down was the first
 * level-1 heading in the file, and it was selected and parsed as that contract. "First heading"
 * and "first line" are only the same thing in a file that opens with a heading, which is exactly the
 * file this rule is about and never the unrelated one it has to reject.
 *
 * `CONTRACT_HEADING` is therefore applied to one line rather than to the whole file, which is also
 * why it is the one pattern here that carries no `m` flag.
 */
const declarationOf = (content: string): RegExpExecArray | null =>
  CONTRACT_HEADING.exec(content.split(/\r?\n/).find((line) => line.trim() !== '') ?? '')

// A markdown table row, matched one line at a time. `[^\n]`, not `.` with the `s` flag: with `s` a
// greedy `.*` no longer stops at a line's own closing pipe, and instead backtracks from the end of
// the file to the LAST `|` that satisfies `$`, so one row's capture swallows every row after it. A
// previous bug in this station came from exactly this shape of mistake (`compile/parse.ts`'s
// comment). Confining the match to a single line is what lets a genuinely malformed row fail on its
// own instead of eating its neighbours.
const TABLE_ROW = /^\|([^\n]*)\|[ \t]*$/gm

const isDelimiterRow = (cells: string[]): boolean => cells.every((c) => /^:?-+:?$/.test(c))

const rowsOf = (content: string): string[][] =>
  [...content.matchAll(TABLE_ROW)].map((m) => m[1].split('|').map((cell) => cell.trim()))

// The contract's spelling of "none" in any cell, the placeholder the guide's template offers.
const EM_DASH = '—'

/**
 * Whether a cell, or one entry of a list cell, names nothing: blank or the `—` placeholder.
 *
 * Exported so a cell that is no list (the `Glue` column, read from `extra` by `checkContract`) reads
 * the placeholder exactly the way `splitList` does.
 */
export const namesNothing = (cell: string): boolean => {
  const trimmed = cell.trim()
  return trimmed === '' || trimmed === EM_DASH
}

// Commas and semicolons both separate entries. The guide's template shows a comma, and a live run
// wrote `Verified by` as `a; b; c`, which a comma-only split read as one name no scenario carries.
// Only outside groups and code spans: a signature like `hold(control, value)` is one entry, and the
// 2026-10-16 run of ticket 151 lost every such export to a split inside its parentheses. Square
// brackets, braces and a type argument list (`Record<string, number>`) group the same way.
const LIST_SEPARATORS = new Set([',', ';'])
const CLOSER: Readonly<Record<string, string>> = { '(': ')', '[': ']', '{': '}', '<': '>' }
const CLOSERS = new Set(Object.values(CLOSER))

// A `<` opens a type argument list only right after a name and before what can start a type
// (`Record<string`, `Array<{`); anywhere else it is prose (`count < 5`, `limit<5`). A `>` after `=`
// or `-` is an arrow, never the end of one.
const NAME_CHAR = /[\w$]/
const TYPE_START = /[A-Za-z_$({['"]/

function opensTypeArguments(cell: string, at: number): boolean {
  return NAME_CHAR.test(cell[at - 1] ?? '') && TYPE_START.test(cell[at + 1] ?? '')
}

// Which brackets group: all of them, all but angle brackets, or none (code spans always do).
type Grouping = 'all' | 'no-angles' | 'none'

// Outside a code span: opens or closes the group the character at `at` starts or ends, if any, on
// `open`, the closers still owed (innermost last).
function trackGroup(cell: string, at: number, grouping: Grouping, open: string[]): void {
  const ch = cell[at]
  if (
    grouping !== 'none' &&
    ch in CLOSER &&
    (ch !== '<' || (grouping === 'all' && opensTypeArguments(cell, at)))
  ) {
    open.push(CLOSER[ch])
    return
  }
  if (!CLOSERS.has(ch) || !open.includes(ch)) return
  // `>` closes only a type argument list that is open, and never as the head of an arrow.
  if (ch !== '>' || (open.at(-1) === '>' && !'=-'.includes(cell[at - 1] ?? ''))) {
    // An unclosed group inside this one (a stray `<`) closes with it.
    open.length = open.lastIndexOf(ch)
  }
}

function splitOutsideGroups(cell: string, grouping: Grouping = 'all'): string[] {
  const angles = grouping === 'all'
  const entries: string[] = []
  let current = ''
  // The closers still owed, innermost last.
  const open: string[] = []
  let inCode = false
  for (let i = 0; i < cell.length; i += 1) {
    const ch = cell[i]
    if (ch === '`') inCode = !inCode
    else if (!inCode) trackGroup(cell, i, grouping, open)
    if (!inCode && open.length === 0 && LIST_SEPARATORS.has(ch)) {
      entries.push(current)
      current = ''
      continue
    }
    current += ch
  }
  entries.push(current)
  // A group that never closed was prose after all: read the cell again without it rather than
  // swallowing the rest of the cell into one entry. A type argument list first (`a<b, c`), as the
  // likelier misreading; then any bracket ("the payload (built by x, y").
  if (angles && open.includes('>')) return splitOutsideGroups(cell, 'no-angles')
  if (open.length > 0) return splitOutsideGroups(cell, 'none')
  return entries
}

/**
 * A list cell (`Fulfills`, `Exposes`, `Verified by`, `Depends on`, and `Consumes`, which
 * `checkContract` reads from `extra`) is names separated by commas or semicolons, with a blank or `—`
 * cell, or entry, meaning none.
 *
 * The one parser for every list column, exported for the one `checkContract` reads itself:
 * `Consumes` used to be split by a second, hand-written parser that did not know the placeholder,
 * so a template-shaped `—` came back red as a consumed name.
 */
export const splitList = (cell: string): string[] =>
  splitOutsideGroups(cell)
    .map((s) => s.trim())
    .filter((s) => !namesNothing(s))

// A `Fulfills` entry, built from `SPEC_ID`'s own shape rather than a second hand-written one: the id,
// optionally followed by its cited version. `SPEC_ID.source` carries its own `^`/`$`; stripped here
// because this pattern anchors one entry of the list, not the whole cell.
//
// Exported so a test can assert directly that a bare id MATCHES with an undefined version group,
// rather than only asserting `parseFulfills`'s output: for a well-formed bare id, a real match and
// the no-match fallback below produce the byte-identical `{ id, version: null }`, so an output-only
// assertion cannot tell "matched with no version" from "the version group stopped being optional" or
// "nothing matched at all".
export const FULFILLS_ENTRY = new RegExp(`^(${SPEC_ID.source.slice(1, -1)})(?:\\s+v(\\d+))?$`)

// Not a throw on a shape `FULFILLS_ENTRY` does not recognise: whether a `Fulfills` entry names a real,
// accepted spec is a question for a later check (`checkContract`, Task 3), not for the parser.
const parseFulfills = (cell: string): SpecRef[] =>
  splitList(cell).map((entry) => {
    const match = FULFILLS_ENTRY.exec(entry)
    return match
      ? { id: match[1], version: match[2] ? Number(match[2]) : null }
      : { id: entry, version: null }
  })

type KnownColumn = 'name' | 'fulfills' | 'exposes' | 'verifiedBy' | 'dependsOn'

const KNOWN_COLUMNS: Record<string, KnownColumn> = {
  Module: 'name',
  Fulfills: 'fulfills',
  Exposes: 'exposes',
  'Verified by': 'verifiedBy',
  'Depends on': 'dependsOn',
}

const emptyModule = (): ModuleEntry => ({
  name: '',
  fulfills: [],
  exposes: [],
  verifiedBy: [],
  dependsOn: [],
  extra: {},
})

// Maps columns by the header row rather than by position, so a column this unit does not know about
// (e.g. `Consumes`) lands in `extra` keyed by its own header name instead of being dropped, and
// neither the column count nor its order is assumed.
const moduleOf = (header: readonly string[], cells: readonly string[]): ModuleEntry => {
  const entry = emptyModule()
  header.forEach((columnName, index) => {
    const cell = cells[index] ?? ''
    const known = KNOWN_COLUMNS[columnName]
    switch (known) {
      case 'name':
        // No list, but `—` names no module here either, so the row reads as one with a blank name.
        entry.name = namesNothing(cell) ? '' : cell
        break
      case 'fulfills':
        entry.fulfills = parseFulfills(cell)
        break
      case 'exposes':
        entry.exposes = splitList(cell)
        break
      case 'verifiedBy':
        entry.verifiedBy = splitList(cell)
        break
      case 'dependsOn':
        entry.dependsOn = splitList(cell)
        break
      default:
        entry.extra[columnName] = cell
    }
  })
  return entry
}

// The `## Deferred` section: its heading, and one bullet per spec id with the reason after a colon.
// Read line by line, never across one (`[ \t]`, not `\s`, for the reason stated at the top of this
// file). The section ends at the next heading or the first table row, so a later bullet list is not
// read as a deferral and the module table keeps every row.
const DEFERRED_HEADING = /^##[ \t]+Deferred[ \t]*$/
// Matched against a trimmed line, so nothing trails the reason. The reason starts at the first
// character after the blanks that `.` matches (no blank, no line terminator): with the blanks and
// the reason kept apart, there is one way to split the rest of the line, and no backtracking.
const DEFERRED_BULLET = /^[-*][ \t]+([^\s:]+)[ \t]*(?::[ \t]*([^ \t\r\n\u2028\u2029].*)?)?$/
const SECTION_END = /^[#|]/
const FENCE = /^(```|~~~)/

/**
 * The deferred specs, or `undefined` when the file has no `## Deferred` section, and the section's
 * lines that are no deferral bullet. A heading inside a fenced block is an example and not a
 * declaration, the same reading `declarationOf` gives the contract heading.
 */
function deferredOf(content: string): { deferred?: DeferredSpec[]; unread: string[] } {
  let deferred: DeferredSpec[] | undefined
  const unread: string[] = []
  let inSection = false
  let inFence = false
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (FENCE.test(trimmed)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    if (DEFERRED_HEADING.test(trimmed)) {
      inSection = true
      deferred ??= []
      continue
    }
    if (!inSection) continue
    if (SECTION_END.test(trimmed)) {
      inSection = false
      continue
    }
    readDeferredLine(trimmed, deferred, unread)
  }
  return { ...(deferred === undefined ? {} : { deferred }), unread }
}

// One non-blank, non-heading line of the `## Deferred` section: a deferral bullet, or unread.
function readDeferredLine(
  trimmed: string,
  deferred: DeferredSpec[] | undefined,
  unread: string[],
): void {
  if (trimmed === '') return
  const bullet = DEFERRED_BULLET.exec(trimmed)
  if (bullet) deferred?.push({ id: bullet[1], reason: bullet[2] ?? '' })
  else unread.push(trimmed)
}

// The `## Work orders` section: a `| Order | Modules |` table, modules comma-separated. Its rows are
// taken out of the text the module table is read from (`workOrdersOf` returns the rest), or every
// group would parse as a module. The section ends at the next heading, like `## Deferred`.
const WORK_ORDERS_HEADING = /^##[ \t]+Work orders[ \t]*$/i
const WORK_ORDER_ORDER = /^\d+$/

// The cells a multi-repo plan may add after `Order | Modules`, by their lower-cased header names.
// They are read only for a run with a confirmed repository set and `WORKFLOW_MULTI_REPO` on
// (`ContractReadOptions.multiRepo`), and then only under a header that names nothing else: without
// the option, or under a two-column header or one naming an unknown cell, the section parses
// exactly as it did before the cells existed (design record 2026-10-26, §15 constraint 6).
const WORK_ORDER_CELLS = new Set([
  'order',
  'modules',
  'repo',
  'after',
  'edge',
  'merge order',
  'alone-safe',
  'confirm',
  'handoff',
])
const isExtendedHeader = (names: string[]): boolean =>
  names.length > 2 &&
  names.includes('order') &&
  names.includes('modules') &&
  names.every((n) => WORK_ORDER_CELLS.has(n))
// `| No change | <repo> | <reason> |`: a confirmed member of the repository set that needs no MR.
const NO_CHANGE = /^no change$/i
const EDGES = ['together', 'released'] as const
const MERGE_ORDERS = ['provider-first', 'any'] as const

/**
 * One row under an extended header, mapped by the header's cell names, or `null` when the row is
 * malformed: a cell count unlike the header's, no order or modules, an unknown `Edge` or
 * `Merge order`, or a non-integer `After` entry. Cells that name nothing are left absent.
 */
function extendedGroupOf(names: string[], cells: string[]): WorkOrderGroup | null {
  if (cells.length !== names.length) return null
  const cell = (name: string): string | undefined => {
    const i = names.indexOf(name)
    return i < 0 || namesNothing(cells[i]) ? undefined : cells[i]
  }
  const order = cell('order')
  const modules = (cell('modules') ?? '')
    .split(',')
    .map((m) => m.trim())
    .filter((m) => m !== '')
  if (order === undefined || !WORK_ORDER_ORDER.test(order) || modules.length === 0) return null
  const after = cell('after')
    ?.split(',')
    .map((a) => a.trim())
    .filter((a) => a !== '')
  if (after?.some((a) => !WORK_ORDER_ORDER.test(a))) return null
  const edge = cell('edge')?.toLowerCase()
  const mergeOrder = cell('merge order')?.toLowerCase()
  if (edge !== undefined && !(EDGES as readonly string[]).includes(edge)) return null
  if (mergeOrder !== undefined && !(MERGE_ORDERS as readonly string[]).includes(mergeOrder))
    return null
  const [repo, aloneSafe, confirm, handoff] = ['repo', 'alone-safe', 'confirm', 'handoff'].map(cell)
  return {
    order: Number(order),
    modules,
    ...(repo === undefined ? {} : { repo }),
    ...(after === undefined || after.length === 0 ? {} : { after: after.map(Number) }),
    ...(edge === undefined ? {} : { edge: edge as WorkOrderGroup['edge'] }),
    ...(mergeOrder === undefined ? {} : { mergeOrder: mergeOrder as WorkOrderGroup['mergeOrder'] }),
    ...(aloneSafe === undefined ? {} : { aloneSafe }),
    ...(confirm === undefined ? {} : { confirm }),
    ...(handoff === undefined ? {} : { handoff }),
  }
}

/**
 * The work-order groups, or `undefined` when the file has no `## Work orders` section; the section's
 * rows that are no group row; and the content without the section's lines. The first table row of
 * the section is its header. Under a two-column header a group row is `| <n> | <module>, <module> |`;
 * under an extended header (`isExtendedHeader`) rows are mapped by the header's cell names and a
 * `| No change | <repo> | <reason> |` row is a group with no modules, numbered after the highest
 * numbered order by its position among the No-change rows. Without `multiRepo` no header is extended.
 */
// What `workOrdersOf` carries from one line of the section to the next.
interface WorkOrdersReading {
  multiRepo: boolean
  workOrders?: WorkOrderGroup[]
  unread: string[]
  noChange: WorkOrderGroup[]
  headerSeen: boolean
  extended: string[] | null
}

function workOrdersOf(
  content: string,
  multiRepo: boolean,
): {
  workOrders?: WorkOrderGroup[]
  unread: string[]
  rest: string
} {
  const reading: WorkOrdersReading = {
    multiRepo,
    unread: [],
    noChange: [],
    headerSeen: false,
    extended: null,
  }
  const rest: string[] = []
  let inSection = false
  let inFence = false
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (FENCE.test(trimmed)) inFence = !inFence
    if (!inFence && WORK_ORDERS_HEADING.test(trimmed)) {
      inSection = true
      reading.headerSeen = false
      reading.extended = null
      reading.workOrders ??= []
      continue
    }
    if (inSection && !inFence && trimmed.startsWith('#')) inSection = false
    if (!inSection || inFence) {
      rest.push(line)
      continue
    }
    readWorkOrderLine(trimmed, reading)
  }
  const { workOrders, unread, noChange } = reading
  const highest = Math.max(0, ...(workOrders ?? []).filter((g) => !g.noChange).map((g) => g.order))
  noChange.forEach((group, i) => (group.order = highest + i + 1))
  return {
    ...(workOrders === undefined ? {} : { workOrders }),
    unread,
    rest: rest.join('\n'),
  }
}

// One line inside the `## Work orders` section, outside a fence: the header row, a group row, or
// unread.
function readWorkOrderLine(trimmed: string, reading: WorkOrdersReading): void {
  if (!trimmed.startsWith('|')) {
    if (trimmed !== '') reading.unread.push(trimmed)
    return
  }
  if (trimmed.length < 2 || !trimmed.endsWith('|')) {
    reading.unread.push(trimmed)
    return
  }
  const cells = trimmed
    .slice(1, -1)
    .split('|')
    .map((c) => c.trim())
  if (isDelimiterRow(cells)) return
  if (!reading.headerSeen) {
    reading.headerSeen = true
    const names = cells.map((c) => c.toLowerCase())
    reading.extended = reading.multiRepo && isExtendedHeader(names) ? names : null
    return
  }
  const group = workOrderGroupOf(cells, reading.extended)
  if (!group) {
    reading.unread.push(trimmed)
    return
  }
  if (group.noChange) reading.noChange.push(group)
  reading.workOrders?.push(group)
}

// The group a row below the header declares, or `null` when it declares none. A `No change` row's
// group is numbered later, by `workOrdersOf`.
function workOrderGroupOf(cells: string[], extended: string[] | null): WorkOrderGroup | null {
  if (extended && cells.length === 3 && NO_CHANGE.test(cells[0])) {
    if (namesNothing(cells[1])) return null
    return {
      order: 0,
      modules: [],
      repo: cells[1],
      noChange: { reason: namesNothing(cells[2]) ? '' : cells[2] },
    }
  }
  if (extended) return extendedGroupOf(extended, cells)
  if (cells.length !== 2 || !WORK_ORDER_ORDER.test(cells[0])) return null
  const modules = cells[1]
    .split(',')
    .map((m) => m.trim())
    .filter((m) => m !== '')
  return modules.length === 0 ? null : { order: Number(cells[0]), modules }
}

// The `## Shared test state` section: one bullet per field the shared acceptance steps set or read.
// Bounded like `## Deferred` (next heading or table row, fences skipped), and only its bullets are
// fields: a prose line declares nothing a module could build against.
const SHARED_TEST_STATE_HEADING = /^##[ \t]+Shared test state[ \t]*$/
// Matched against a trimmed line, so the field ends in a non-blank and nothing trails it. It starts
// at the first character after the blanks that `.` matches (no blank, no line terminator), which
// leaves one way to split the line and nothing to backtrack over.
const STATE_BULLET = /^[-*][ \t]+([^ \t\r\n\u2028\u2029].*)$/

/** The section's bullets without their marker, or `undefined` when the file has no such section. */
function sharedTestStateOf(content: string): string[] | undefined {
  let fields: string[] | undefined
  let inSection = false
  let inFence = false
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (FENCE.test(trimmed)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    if (SHARED_TEST_STATE_HEADING.test(trimmed)) {
      inSection = true
      fields ??= []
      continue
    }
    if (!inSection) continue
    if (SECTION_END.test(trimmed)) {
      inSection = false
      continue
    }
    const bullet = STATE_BULLET.exec(trimmed)
    if (bullet) fields?.push(bullet[1])
  }
  return fields
}

/** How a contract is read beyond its text. */
export interface ContractReadOptions {
  /**
   * The run has a confirmed repository set and `WORKFLOW_MULTI_REPO` is on (in the Pod:
   * `.harness/work-orders.md` is mounted), so the work-order section's multi-repo cells are read.
   * Absent or false, the section is read as before the cells existed.
   */
  multiRepo?: boolean
}

/**
 * A file declares itself a contract by its opening heading, the convention a station-0 spec and
 * `plan.md` already follow (`station0/compile/parse.ts`'s `isSpecFile`, `compile/parse.ts`'s
 * `isPlanFile`). Unlike those two this takes the file's content directly rather than a workspace to
 * search: picking the contract out of a set of files is `contractFrom`'s job, below.
 */
export function parseContract(
  content: string,
  options: ContractReadOptions = {},
): ContractArtifact {
  const workOrder = declarationOf(content)
  if (!workOrder) return { ...EMPTY_CONTRACT }

  const version = VERSION_LINE.exec(content)
  const cutFrom = CUT_FROM_LINE.exec(content)

  const {
    workOrders,
    unread: workOrdersUnread,
    rest: withoutWorkOrders,
  } = workOrdersOf(content, options.multiRepo === true)
  // The Interfaces section is taken out of the module-table text too: its lines are no module rows.
  const { interfaces, unread: interfacesUnread, rest } = interfacesOf(withoutWorkOrders)
  const [header, ...dataRows] = rowsOf(rest).filter((cells) => !isDelimiterRow(cells))
  const { deferred, unread } = deferredOf(content)
  const sharedTestState = sharedTestStateOf(content)

  return {
    declared: true,
    workOrder: workOrder[1],
    version: version ? Number(version[1]) : null,
    cutFrom: cutFrom ? { plan: cutFrom[1], version: Number(cutFrom[2]) } : null,
    modules: header ? dataRows.map((cells) => moduleOf(header, cells)) : [],
    // Only set when the file has the section, so a contract without one parses to exactly what it
    // parsed to before the section existed.
    ...(deferred === undefined ? {} : { deferred }),
    ...(unread.length === 0 ? {} : { deferredUnread: unread }),
    ...(workOrders === undefined ? {} : { workOrders }),
    ...(workOrdersUnread.length === 0 ? {} : { workOrdersUnread }),
    ...(sharedTestState === undefined ? {} : { sharedTestState }),
    ...(interfaces === undefined ? {} : { interfaces }),
    ...(interfacesUnread.length === 0 ? {} : { interfacesUnread }),
  }
}

// The seam this file's own comment on `parseContract` used to name as unbuilt: a station-1 round's
// workspace carries a plan AND a contract (`compile/parse.ts`'s `parsePlan` reads the same array),
// so something has to pick the one file that declares itself a contract out of the rest. `.md`
// first, then `declarationOf`, in that order: `CONTRACT_HEADING.test(f.content)` alone would match a
// `# CONTRACT-…` line anywhere in the file, including inside a fenced example in an unrelated `.md`,
// and would match it in a non-`.md` file (a `.feature` file, say) too.
//
// The fenced-example half of that sentence is only true of `declarationOf`, and was not true of the
// first-LEVEL-1-heading test this used to run: an `.md` with `##` headings and a fenced
// `# CONTRACT-…` further down had no earlier level-1 heading to lose to, so it was selected and
// parsed in full. Requiring the declaration on the file's first non-blank line is what makes the
// claim hold.
const isContractFile = (f: WorkspaceFile): boolean =>
  f.path.endsWith('.md') && declarationOf(f.content) !== null

/**
 * Finds the one contract file in a workspace and parses it — never more than one file, and never
 * more than once. Mirrors `parsePlan(files)`'s own find-then-parse-once shape rather than mapping
 * `parseContract` over every file and filtering afterwards, which would parse files that were never
 * candidates at all (a `.feature` file, a fenced example) and parse the real contract redundantly
 * alongside them.
 *
 * A workspace with no such file yields `EMPTY_CONTRACT`, exactly what `parseContract` itself returns
 * for a file with no contract heading — the two "no contract here" cases stay indistinguishable on
 * purpose, both read by `checkContract` as `contract-not-declared`.
 */
export function contractFrom(
  files: readonly WorkspaceFile[],
  options: ContractReadOptions = {},
): ContractArtifact {
  const contractFile = contractFileOf(files)
  return contractFile ? parseContract(contractFile.content, options) : { ...EMPTY_CONTRACT }
}

/**
 * The one file of `files` that declares itself the contract, the same one `contractFrom` parses, or
 * `undefined`. `planFileOf`'s counterpart, for the same reader.
 */
export function contractFileOf(files: readonly WorkspaceFile[]): WorkspaceFile | undefined {
  return files.find(isContractFile)
}

/** Every file of `files` that declares itself a contract, with the work order it declares. */
export function contractDeclarationsOf(
  files: readonly WorkspaceFile[],
): { path: string; workOrder: string }[] {
  return files.flatMap((f) => {
    const declared = f.path.endsWith('.md') ? declarationOf(f.content) : null
    return declared === null ? [] : [{ path: f.path, workOrder: declared[1] }]
  })
}
