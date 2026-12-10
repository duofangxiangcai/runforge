import type { InterfaceBlock } from './contract-artifact'

// The contract's `## Interfaces` section (run-analysis fixes 2026-11-11, contract WP): one block per
// interface a cross-repository work-order `Handoff` names, with the request and one JSON response
// example per outcome. AIWB-9 left the wire shape to station 2, and each member of the pair
// invented its own (`timeWindows` vs `redeliveryTimeWindows`). The block pins it in the plan, both
// member briefs carry it, and station 2's `interface-fixture` gate holds both sides' tests to it.
//
// Read line by line like the other sections of `parse.ts` (`[ \t]`, never `\s`). The section runs
// from its heading to the next level-1 or level-2 heading; `###` opens a block and `####` a
// response, whose fenced body is the example.

const SECTION_HEADING = /^##[ \t]+Interfaces[ \t]*$/i
const SECTION_END = /^#{1,2}[ \t]/
const BLOCK_HEADING = /^###[ \t]+(\S+)[ \t]*$/
const RESPONSE_HEADING = /^####[ \t]+Response:[ \t]*(\S(?:.*\S)?)[ \t]*$/i
const FIELD = /^(?:[-*][ \t]+)?([A-Za-z][A-Za-z ]*?):[ \t]*(.*)$/
const FENCE = /^(```|~~~)/
// The contract's placeholder for none (`parse.ts`'s `namesNothing`, U+2014), and the word. A
// `Parameters: none` line states that the request takes none, so only an empty one names nothing.
const isNone = (value: string): boolean => value === '' || value === '—' || /^none$/i.test(value)

/**
 * Whether `id` may name an interface. It becomes the fixture's mount path
 * (`.harness/interfaces/<id>.json`), so it holds only letters, digits, `.`, `_` and `-`, and
 * no `..`; the contract check reds any other as `interface-malformed` (review 2026-11-11).
 */
export const isInterfaceId = (id: string): boolean =>
  /^[A-Za-z0-9._-]+$/.test(id) && !id.includes('..')

type Field = 'providerModule' | 'consumerModules' | 'method' | 'path' | 'parameters'

const FIELDS: Readonly<Record<string, Field>> = {
  'provider module': 'providerModule',
  'consumer module': 'consumerModules',
  'consumer modules': 'consumerModules',
  method: 'method',
  path: 'path',
  parameters: 'parameters',
}

/** What `interfacesOf` reads: the blocks (absent without a section), lines outside any block, and
 * the content with the section's lines taken out, which the module table is read from. */
export interface InterfacesReading {
  interfaces?: InterfaceBlock[]
  unread: string[]
  rest: string
}

const emptyBlock = (id: string): InterfaceBlock => ({
  id,
  providerModule: null,
  consumerModules: [],
  method: null,
  path: null,
  parameters: null,
  responses: [],
  unread: [],
})

interface Reading {
  blocks: InterfaceBlock[]
  unread: string[]
  block: InterfaceBlock | null
  // The outcome whose fenced example is being read, and its lines so far.
  response: { outcome: string; lines: string[] | null } | null
}

export function interfacesOf(content: string): InterfacesReading {
  const rest: string[] = []
  let reading: Reading | null = null
  let inSection = false
  let outerFence = false
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim()
    const inResponseFence = reading?.response?.lines != null
    if (!inSection) {
      if (FENCE.test(trimmed)) outerFence = !outerFence
      if (!outerFence && SECTION_HEADING.test(trimmed)) {
        inSection = true
        reading ??= { blocks: [], unread: [], block: null, response: null }
        continue
      }
      rest.push(line)
      continue
    }
    if (!inResponseFence && SECTION_END.test(trimmed)) {
      closeBlock(reading!)
      inSection = false
      rest.push(line)
      continue
    }
    readLine(trimmed, reading!)
  }
  if (reading === null) return { unread: [], rest: rest.join('\n') }
  closeBlock(reading)
  return { interfaces: reading.blocks, unread: reading.unread, rest: rest.join('\n') }
}

function closeBlock(reading: Reading): void {
  closeResponse(reading)
  if (reading.block !== null) reading.blocks.push(reading.block)
  reading.block = null
}

function closeResponse(reading: Reading): void {
  const { response, block } = reading
  if (response === null || block === null) return
  block.responses.push({
    outcome: response.outcome,
    json: (response.lines ?? []).join('\n').trim(),
  })
  reading.response = null
}

function readLine(trimmed: string, reading: Reading): void {
  const { response } = reading
  if (response?.lines != null) {
    if (FENCE.test(trimmed)) closeResponse(reading)
    else response.lines.push(trimmed)
    return
  }
  if (trimmed === '') return
  const heading = BLOCK_HEADING.exec(trimmed)
  if (heading) {
    closeBlock(reading)
    reading.block = emptyBlock(heading[1].replace(/^`|`$/g, ''))
    return
  }
  const block = reading.block
  if (block === null) {
    reading.unread.push(trimmed)
    return
  }
  const outcome = RESPONSE_HEADING.exec(trimmed)
  if (outcome) {
    closeResponse(reading)
    reading.response = { outcome: outcome[1], lines: null }
    return
  }
  if (response !== null && FENCE.test(trimmed)) {
    response.lines = []
    return
  }
  if (response !== null) {
    // Prose between a response heading and its fence: the example is the fence, nothing else.
    block.unread.push(trimmed)
    return
  }
  readField(trimmed, block)
}

function readField(trimmed: string, block: InterfaceBlock): void {
  const match = FIELD.exec(trimmed)
  const field = match ? FIELDS[match[1].trim().toLowerCase()] : undefined
  if (!match || field === undefined) {
    block.unread.push(trimmed)
    return
  }
  const value = match[2].trim().replace(/^`([^`]*)`$/, '$1')
  if (field === 'consumerModules') {
    block.consumerModules.push(
      ...value
        .split(',')
        .map((m) => m.trim().replace(/^`|`$/g, ''))
        .filter((m) => !isNone(m)),
    )
    return
  }
  if (field === 'parameters') block.parameters = value === '' ? null : value
  else block[field] = isNone(value) ? null : value
}

/** A response example's value, or `undefined` when its text is no JSON. */
export function responseValue(json: string): unknown {
  try {
    return JSON.parse(json) as unknown
  } catch {
    return undefined
  }
}

// One block as it is compared: every field, the responses by outcome with their JSON by value.
function comparable(block: InterfaceBlock): unknown {
  return {
    id: block.id,
    providerModule: block.providerModule,
    consumerModules: [...block.consumerModules].sort(),
    method: block.method?.toUpperCase() ?? null,
    path: block.path,
    parameters: block.parameters,
    responses: [...block.responses]
      .sort((a, b) => (a.outcome < b.outcome ? -1 : a.outcome > b.outcome ? 1 : 0))
      .map((r) => [r.outcome, canonicalObject(responseValue(r.json) ?? r.json)]),
  }
}

// A JSON value with every object's keys sorted, so key order never makes two examples differ.
function canonicalObject(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalObject)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonicalObject((value as Record<string, unknown>)[k])]),
    )
  }
  return value
}

/** Whether two `## Interfaces` sections say the same: same ids, fields and responses by value. */
export function sameInterfaces(
  a: readonly InterfaceBlock[],
  b: readonly InterfaceBlock[],
): boolean {
  const key = (blocks: readonly InterfaceBlock[]) =>
    JSON.stringify([...blocks].sort((x, y) => (x.id < y.id ? -1 : 1)).map(comparable))
  return key(a) === key(b)
}

/** The fixture station 2 mounts as `.harness/interfaces/<id>.json`. */
export interface InterfaceFixture {
  id: string
  method: string | null
  path: string | null
  parameters: string | null
  responses: Record<string, unknown>
}
