/**
 * Copied from the old gate/panel (JDG §9.6, K-133). The stages a deployment allows are chosen by
 * JDG_LANE_REPAIR in lane-verdict.ts: `strip-fences` enables `extracted`, `trailing-commas` enables
 * `repaired` (which also escapes unescaped quotes and raw newlines inside strings: syntax only, never
 * a value). The verdict schema stays the judge of every candidate.
 *
 * Reading a reviewer's TEXT answer as JSON, tolerantly but without inventing anything.
 *
 * Why this exists: a reviewer is told to answer with one JSON object, and the cheaper models break
 * that in a handful of mechanical ways while the verdict itself is perfectly good. Measured live on
 * 2026-10-08 (ticket 114, work order `114#7`, reviewer `openrouter/z-ai/glm-5.3-flash`): three
 * planning rounds in a row were sent back with nothing but `unparsable` lanes, and the run was
 * escalated to a person over answers that were verdicts. The typical breakage is a string value
 * quoting plan text with its double quotes unescaped, e.g. `"issue":"returns {"ok": true} ..."`;
 * prose around the object, a trailing comma and typographic quotes as delimiters follow.
 *
 * The rule this file keeps: it produces CANDIDATES and never decides. Every candidate is handed to
 * `parseVerdict`, which applies the unchanged verdict schema, and the first candidate that passes it
 * wins. A repair that yields an object of the wrong shape is therefore still `unparsable`, and a
 * red verdict without findings is still `inconsistent` at the fold: repairing the syntax can make a
 * verdict readable, never make one up.
 *
 * Repair order, least invasive first, so the answer is changed no more than it has to be:
 *   1. `strict`     — the text as it is (minus surrounding whitespace).
 *   2. `extracted`  — the outermost `{...}`: from the first `{` to the last `}`. This drops prose
 *                     before or after the object and a code fence around it. Deliberately not a
 *                     brace-balancing scan: with unescaped quotes in the strings, a string-aware
 *                     balancer is exactly what cannot be trusted to find the end.
 *   3. `repaired`   — on the extracted text: typographic double quotes normalised to `"`, then one
 *                     grammar-aware pass that escapes a `"` inside a string whenever what follows it
 *                     cannot end that string, escapes raw newlines/tabs inside strings, and drops a
 *                     comma directly before `}` or `]`.
 * Each later stage only runs when every earlier one failed to yield a verdict.
 *
 * Bounds: no repair is attempted on an answer longer than `REPAIR_MAX_CHARS` (a verdict is a few
 * kilobytes; anything far larger is not a malformed verdict), and the repair pass is a single linear
 * scan whose lookahead skips whitespace only, so its cost is linear in the answer.
 */

/** The longest answer the extraction and repair stages are attempted on. */
export const REPAIR_MAX_CHARS = 64_000

export type RepairStage = 'strict' | 'extracted' | 'repaired'

export interface JsonCandidate {
  readonly stage: RepairStage
  readonly value: unknown
}

function tryParse(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch {
    return { ok: false }
  }
}

/**
 * The parsed candidates of one answer, in repair order, lazily: a caller that accepts the first one
 * never pays for the later stages. A stage whose text is identical to an earlier one, or that does
 * not parse, yields nothing.
 */
export function* jsonCandidates(text: string): Generator<JsonCandidate> {
  for (const candidate of ownCandidates(text)) {
    yield candidate
    // The turn envelope (`{"content": "<the verdict as a string>", "tool_calls": []}`) the chat
    // transports ask a model to wrap its answer in, left on by a model that ended the turn with it
    // (live test 2026-11-16): the verdict is what its `content` reads as, tried at the same stage.
    const inner = envelopeContent(candidate.value)
    if (inner !== undefined) yield* ownCandidates(inner)
  }
}

function envelopeContent(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const v = value as Record<string, unknown>
  return typeof v.content === 'string' && v.status === undefined ? v.content : undefined
}

function* ownCandidates(text: string): Generator<JsonCandidate> {
  const trimmed = text.trim()
  const strict = tryParse(trimmed)
  if (strict.ok) yield { stage: 'strict', value: strict.value }
  if (trimmed.length > REPAIR_MAX_CHARS) return

  const start = trimmed.indexOf('{')
  if (start === -1) return
  const end = trimmed.lastIndexOf('}')
  const extracted = end > start ? trimmed.slice(start, end + 1) : ''
  if (extracted !== '' && extracted !== trimmed) {
    const parsed = tryParse(extracted)
    if (parsed.ok) yield { stage: 'extracted', value: parsed.value }
  }

  // The answer to the end of the text is read as well: a verdict whose last closers were never
  // written has no `}` to end an extraction at (`repairJsonText` closes the object at the end).
  for (const source of new Set([extracted, trimmed.slice(start)])) {
    if (source === '') continue
    const repaired = repairJsonText(normaliseSmartQuotes(source))
    if (repaired === extracted || repaired === '{}') continue
    const parsed = tryParse(repaired)
    if (parsed.ok) {
      yield { stage: 'repaired', value: parsed.value }
      return
    }
  }
}

/**
 * Typographic double quotes as `"`. Only the double ones: `’` is an apostrophe in ordinary prose far
 * more often than a delimiter, and JSON has no single-quoted strings for it to delimit. One used as
 * content inside a string becomes a plain `"` here and is escaped by `repairJsonText`.
 */
export function normaliseSmartQuotes(text: string): string {
  return text.replace(/[“”„‟″]/g, '"')
}

const WHITESPACE = new Set([' ', '\t', '\n', '\r'])
const VALUE_START = /["{[\-0-9tfn]/

function nextSignificant(text: string, from: number): number {
  let i = from
  while (i < text.length && WHITESPACE.has(text[i])) i++
  return i
}

/**
 * Whether what follows a `}` or `]` that would close the current container can follow a value:
 * another member, the end of the enclosing container, or the end of the text.
 */
function closesContainer(text: string, at: number): boolean {
  const next = nextSignificant(text, at + 1)
  return next >= text.length || text[next] === ',' || text[next] === '}' || text[next] === ']'
}

/**
 * Whether the `"` at `at` opens a key: the string it opens ends, at its first unescaped `"`, before
 * a `:`. Prose quoting a list (`"a", "b"`) puts a `"` after a `,` too, and only this tells it from
 * the next member of the object (live test 2026-11-16).
 */
function startsKey(text: string, at: number): boolean {
  let i = at + 1
  while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1
  return i < text.length && text[nextSignificant(text, i + 1)] === ':'
}

/**
 * Whether the `"` at `at` can end a string in this position. A key ends at a `:`. A value ends at the
 * end of the text, at a `,` that is followed by what the container takes next (a key in an object,
 * any value in an array, or the container's end for a trailing comma), or at the bracket that closes
 * the container it sits in when that bracket is itself followed by something a value may be.
 */
function canClose(text: string, at: number, role: 'key' | 'value', container: string): boolean {
  const next = nextSignificant(text, at + 1)
  if (role === 'key') return text[next] === ':'
  if (next >= text.length) return true
  const c = text[next]
  if (c === ',') {
    const after = nextSignificant(text, next + 1)
    if (after >= text.length) return false
    const a = text[after]
    if (a === '}' || a === ']') return true
    return container === '{' ? a === '"' && startsKey(text, after) : VALUE_START.test(a)
  }
  if (c === '}' && container === '{') return closesContainer(text, next)
  if (c === ']' && container === '[') return closesContainer(text, next)
  return false
}

const CONTROL_ESCAPES: Record<string, string> = { '\n': '\\n', '\r': '\\r', '\t': '\\t' }

/**
 * One grammar-aware pass over almost-JSON. Inside a string, a `"` that cannot end the string where
 * it stands (`canClose`) is content and gets escaped, and raw newlines and tabs are escaped. Outside
 * a string, a comma directly before `}` or `]` is dropped. Everything else is copied unchanged, so
 * valid JSON comes out exactly as it went in.
 */
export function repairJsonText(text: string): string {
  let out = ''
  const state: RepairState = { stack: [], expectKey: false, inString: false, role: 'value' }
  let i = 0
  while (i < text.length) {
    const container = state.stack.at(-1) ?? ''
    const step = state.inString
      ? inStringStep(text, i, state, container)
      : structuralStep(text, i, state, container)
    out += step.emit
    i += step.used
  }
  // Text that ends inside the top-level object (a notes string or the object itself left open):
  // closed, and only there. An unfinished nested value stays unfinished and fails to parse.
  if (state.stack.length === 1) out += (state.inString ? '"' : '') + '}'
  return out
}

interface RepairState {
  stack: string[]
  // Whether the next string opened in the current object is a key: after `{` and after `,`.
  expectKey: boolean
  inString: boolean
  role: 'key' | 'value'
}

function validEscapeAt(text: string, i: number): boolean {
  const next = text[i + 1]
  if (next === 'u') return /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))
  return '"\\/bfnrt'.includes(next)
}

// One step inside a string: what to emit for the character at `i`, and how many characters it used.
function inStringStep(
  text: string,
  i: number,
  state: RepairState,
  container: string,
): { emit: string; used: number } {
  const c = text[i]
  if (c === '\\' && i + 1 < text.length) {
    // A backslash that starts no JSON escape (`\S` in quoted code, `\`` in a markdown span) is
    // content: it is escaped itself and the next character is read on its own.
    return validEscapeAt(text, i) ? { emit: c + text[i + 1], used: 2 } : { emit: '\\\\', used: 1 }
  }
  if (c !== '"') return { emit: CONTROL_ESCAPES[c] ?? c, used: 1 }
  if (!canClose(text, i, state.role, container)) return { emit: '\\"', used: 1 }
  state.inString = false
  return { emit: c, used: 1 }
}

// One step outside a string: what to emit for the character at `i`, tracking the structure.
function structuralStep(
  text: string,
  i: number,
  state: RepairState,
  container: string,
): { emit: string; used: number } {
  const c = text[i]
  if (c === '"') {
    state.inString = true
    state.role = container === '{' && state.expectKey ? 'key' : 'value'
  } else if (c === ',') {
    const next = nextSignificant(text, i + 1)
    if (text[next] === '}' || text[next] === ']') return { emit: '', used: 1 }
    state.expectKey = container === '{'
  } else if (c === '{' || c === '[') {
    state.stack.push(c)
    state.expectKey = c === '{'
  } else if (c === '}' || c === ']') {
    state.stack.pop()
    state.expectKey = false
  } else if (c === ':') {
    state.expectKey = false
  }
  return { emit: c, used: 1 }
}
