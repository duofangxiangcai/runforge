import { Logger } from '@nestjs/common'
import { ESCALATION_LEVELS, SEARCH_STEPS } from './escalation.types'
import type { Escalation, EscalationLevel, SearchStep } from './escalation.types'
import { anyMarker, endOfObject, isLinePrefix, lineMarker, type MarkerWord } from './marker-line'

export { startsWithMarker, type MarkerWord } from './marker-line'

// The agent marks an escalation with a line reading ESCALATION followed by a JSON object. The
// payload is short and structured, so JSON is right here — unlike core/text-clarify/clarify-protocol.ts,
// whose payload is long freeform prose and which splits on the first newline for that reason. The
// brace-balanced scan is the shape cli-agentic-streamer.ts already uses for structured payloads: a
// JSON string may itself contain braces, so counting depth outside string literals is the only way
// to find the end of the object.
//
// Where a marker counts (the start of a line, with the dressings a model adds) is `marker-line.ts`.

const logger = new Logger('escalation-protocol')

/**
 * The JSON text of every `word` marker in `raw`, in order: what `parseEscalations` and station 0's
 * withdrawal reader parse. `reader` names the caller in the log lines.
 *
 * Every marker is independent: a later, well-formed one must be found even when an earlier one never
 * closes. Each unreadable one is skipped rather than stopping the scan, and logged so the drop is
 * visible instead of silently narrowing the result. A marker word followed by an object in the middle
 * of a line is not read either, and is logged too: that is almost certainly a real marker in the
 * wrong place, while prose that only mentions the word (no object after it) stays silent.
 */
export function markedObjects(raw: string, word: MarkerWord, reader: string): string[] {
  const found: string[] = []
  const read: { from: number; to: number }[] = []
  const marker = lineMarker(word)
  for (;;) {
    const match = marker.exec(raw)
    if (match === null) break
    const markerAt = match.index
    // The lookahead guarantees the brace: only whitespace stands between the marker and it.
    const braceAt = raw.indexOf('{', markerAt + match[0].length)
    const end = endOfObject(raw, braceAt)
    if (end < 0) {
      logger.warn(`${reader}: marker at ${markerAt} has an unterminated object, skipping it`)
      marker.lastIndex = braceAt + 1
      continue
    }
    found.push(raw.slice(braceAt, end))
    read.push({ from: markerAt, to: end })
    marker.lastIndex = end
  }
  for (const match of raw.matchAll(anyMarker(word))) {
    const at = match.index
    if (read.some((r) => at >= r.from && at < r.to)) continue
    if (isLinePrefix(raw.slice(raw.lastIndexOf('\n', at - 1) + 1, at))) continue
    logger.warn(
      `${reader}: ${word} at ${at} is followed by an object but does not start a line, so it is ` +
        'not read as a marker',
    )
  }
  return found
}

export function parseEscalations(raw: string): Escalation[] {
  return markedObjects(raw, 'ESCALATION', 'parseEscalations')
    .map(fromPayload)
    .filter((e): e is Escalation => e !== null)
}

// The scan for the end of the object behind a marker (`marker-line.ts`, which has no imports, so the
// journal check bundled for the Pod runs the same one). Re-exported here, where the ruling parser in
// product-owner.agent.ts and station 2's claim markers import it.
export { endOfObject }

function fromPayload(json: string): Escalation | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const record = parsed as Record<string, unknown>
  const question = typeof record.question === 'string' ? record.question.trim() : ''
  // No question, no escalation: an escalation exists to name a missing fact, and one that names
  // none has nothing for any level to route.
  if (!question) return null
  const named = record.level
  const levelled = (ESCALATION_LEVELS as readonly unknown[]).includes(named)
  return {
    // Neither refused nor silently accepted. Refusing would stop the line, which is what the loop
    // exists to prevent; level 4 is the only level that reaches a human, and an unclassifiable
    // question cannot be routed safely to station 0 or station 1.
    level: levelled ? (named as EscalationLevel) : 4,
    question,
    searched: readSteps(record.searched),
    classified: levelled ? 'by-agent' : 'unclassified-defaulted',
    ...(typeof record.namesSpec === 'string' && record.namesSpec.trim()
      ? { namesSpec: record.namesSpec.trim() }
      : {}),
    // Dropped, never coerced, the same posture as `namesSpec`: a value outside the protocol is the
    // agent getting it wrong, and the reader of a level 1 has a strict default for an absent one.
    ...(record.kind === 'what' || record.kind === 'how' ? { kind: record.kind } : {}),
    ...(typeof record.userFacing === 'boolean' ? { userFacing: record.userFacing } : {}),
    // Dropped for any other value, for the same reason: the routing it changes is the operator's.
    ...(record.fault === 'environment' ? { fault: 'environment' as const } : {}),
  }
}

function readSteps(value: unknown): SearchStep[] {
  if (!Array.isArray(value)) return []
  return value.filter((s): s is SearchStep => (SEARCH_STEPS as readonly unknown[]).includes(s))
}
