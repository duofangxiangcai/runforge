import { endOfObject } from './text-util'

/**
 * Every `<MARKER> {json}` object in agent-authored text, in order.
 *
 * The shape `ESCALATION` already uses, and the SAME scan: `endOfObject` is exported from
 * `escalation-protocol.ts` for exactly this reason, and its header records what went wrong when a
 * second reader sliced to the end of the output instead — trailing prose made `JSON.parse` throw,
 * and models routinely add trailing prose.
 *
 * Callers must pass text already filtered to the kinds an Agent may contribute (`agentTextOf`,
 * which skips `failure` entries). That filter is the trust boundary: without it a gate detail the
 * harness composed could become a claim no Agent ever made.
 *
 * Returns what it understood and never throws, the posture `parseAgentJournal` takes for the same
 * input. Dropping a malformed claim is fail-CLOSED for both callers — a touched test file with no
 * claim is what reddens `red-run`, and an empty step list is what reddens `self-review`.
 */
export function parseMarkerObjects(raw: string, marker: string): unknown[] {
  const found: unknown[] = []
  let cursor = 0
  for (;;) {
    const markerAt = raw.indexOf(marker, cursor)
    if (markerAt < 0) return found
    // A marker starts a line or it is not a marker: an Agent describing the protocol in prose must
    // not produce a claim. Resume from just past the WORD, never from the end of whatever object
    // follows it: the next `{` after a mid-sentence mention belongs to the next line's legitimate
    // marker, so consuming it here would silently swallow a well-formed claim instead of merely
    // declining to invent one from the prose.
    if (markerAt > 0 && raw[markerAt - 1] !== '\n') {
      cursor = markerAt + marker.length
      continue
    }
    const braceAt = raw.indexOf('{', markerAt + marker.length)
    if (braceAt < 0) return found
    const end = endOfObject(raw, braceAt)
    if (end < 0) return found
    try {
      found.push(JSON.parse(raw.slice(braceAt, end)))
    } catch {
      // Understood nothing; the next marker still gets its turn.
    }
    cursor = end
  }
}

/** How much of a misplaced marker's line a verdict quotes. */
const EXCERPT_LENGTH = 160

/**
 * Every `<MARKER> {json}` that `parseMarkerObjects` declined because the marker does not start a
 * line, as a short excerpt of its line. Only a marker followed by an object that parses counts: a
 * prose mention of the protocol (`the SELF-REVIEW line`) carries none and is not a finding.
 *
 * Still not a claim. The line-start rule stands, so a gate reading these stays fail-closed; what
 * changes is that the verdict can say why it read nothing. Attempt 109 of the 2026-10-14 live run
 * of ticket 119 (JobRun 14) began its journal body with "Implemented in full. SELF-REVIEW {...}",
 * and `self-review` said "recorded no steps at all", which sent the Agent looking for a missing
 * record instead of a line break.
 */
export function misplacedMarkers(raw: string, marker: string): string[] {
  const found: string[] = []
  let cursor = 0
  for (;;) {
    const markerAt = raw.indexOf(marker, cursor)
    if (markerAt < 0) return found
    cursor = markerAt + marker.length
    if (markerAt === 0 || raw[markerAt - 1] === '\n') continue
    const braceAt = raw.slice(cursor).search(/\S/) + cursor
    if (braceAt < cursor || raw[braceAt] !== '{') continue
    const end = endOfObject(raw, braceAt)
    if (end < 0) continue
    try {
      JSON.parse(raw.slice(braceAt, end))
    } catch {
      continue
    }
    const lineStart = raw.lastIndexOf('\n', markerAt) + 1
    const lineEnd = raw.indexOf('\n', end)
    const line = raw.slice(lineStart, lineEnd < 0 ? raw.length : lineEnd)
    found.push(excerptAround(line, markerAt - lineStart))
    cursor = end
  }
}

// The line, or the part of it that starts shortly before the marker, at most `EXCERPT_LENGTH`.
function excerptAround(line: string, at: number): string {
  if (line.length <= EXCERPT_LENGTH) return line
  const from = Math.max(0, at - 20)
  const cut = line.slice(from, from + EXCERPT_LENGTH - 6)
  return `${from > 0 ? '...' : ''}${cut}${from + cut.length < line.length ? '...' : ''}`
}
