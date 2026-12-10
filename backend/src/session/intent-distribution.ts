// `UC-KNOW-25`: "The distribution of declared intents shows whether the vocabulary is gamed instead
// of used." The recording side already exists — `session-toolset.ts` writes every declaration and
// every refusal through `SessionTelemetry` — so what this module adds is the reading side: the
// report that turns those rows into shares.
//
// Pure module: no Nest, no pg, no fs. It judges entries it is handed, the way `passing-run.ts`
// judges a run, so the rule can be exercised without an audit store behind it.

import type { AuditEntry } from '../core/audit/audit.store'
import { VOCABULARY } from './intent-vocabulary'
import { TOOL_CLASSES, type ToolClass } from './session-rules'

export const DECLARED_ACTION = 'session.intent.declared'
export const REFUSED_ACTION = 'session.intent.refused'
export const OBSERVATION_ACTION = 'session.observation'

export interface IntentShare {
  intent: string
  count: number
  /** `count / total`, and never `NaN`: a period with no declarations reports no shares at all. */
  share: number
}

export interface RefusedIntent {
  intent: string
  count: number
}

export interface IntentDistribution {
  /** The start of the period the report covers, as the caller named it. */
  since: string
  /** Declarations in the period. The denominator of every share, and nothing else. */
  total: number
  shares: IntentShare[]
  /**
   * Words tried and refused, counted apart.
   *
   * **No share, deliberately.** A refused word is not a declared intent, so it has no denominator
   * that means anything: counting it in `total` would dilute every share by how badly callers
   * guessed, and giving it a share of its own invites a reader to compare the two numbers as though
   * they were the same measurement. Dropping it was the other option and is worse — a refusal is
   * the one event that evidences a vocabulary being gamed rather than used, which is why
   * `session-toolset.ts` records the attempted word instead of only the refusal.
   */
  refused: RefusedIntent[]
  /**
   * True when the entries handed over were cut off rather than the whole period.
   *
   * A distribution over a cut-off window is not the period's distribution, and a reader cannot tell
   * the two apart from the numbers — every share still sums to one. The caller knows (it made the
   * query), this module does not, so it is passed in rather than inferred.
   */
  truncated: boolean
}

/** The `intent` an entry carries, or `null` for a row written without one. */
function intentOf(entry: AuditEntry): string | null {
  const intent = (entry.detail as { intent?: unknown } | undefined)?.intent
  return typeof intent === 'string' && intent !== '' ? intent : null
}

function tally(entries: readonly AuditEntry[], action: string): Map<string, number> {
  const counts = new Map<string, number>()
  for (const entry of entries) {
    if (entry.action !== action) continue
    const intent = intentOf(entry)
    if (intent === null) continue
    counts.set(intent, (counts.get(intent) ?? 0) + 1)
  }
  return counts
}

/**
 * The share of each intent over a period, plus the words that were refused in it.
 *
 * @param entries audit rows for the period — extra actions are ignored, so a caller may hand over
 *   whatever query it made rather than filtering first.
 * @param since the start of the period, carried into the report as the caller named it
 * @param opts `truncated` when the caller's read was cut off and these are not all the period's rows
 */
export function intentDistribution(
  entries: readonly AuditEntry[],
  since: string,
  opts: { truncated?: boolean } = {},
): IntentDistribution {
  const truncated = opts.truncated ?? false
  const declared = tally(entries, DECLARED_ACTION)
  const total = [...declared.values()].reduce((sum, count) => sum + count, 0)

  // A period with nothing declared reports NO shares, rather than the vocabulary at zero. The two
  // read differently and only one of them is true: six zeroes say "these six intents were each
  // declared no times", which is a measurement, while an empty period is the absence of one. It is
  // also what keeps `share` off a zero denominator.
  if (total === 0) return { since, total, shares: [], refused: refusedRows(entries), truncated }

  // The vocabulary first, so an intent nobody declared appears at zero: "nobody ever declares
  // `reviewing`" is itself the signal this report exists to show, and a row omitted is a signal
  // deleted. Then anything declared that the vocabulary does not hold — `parseIntent` refuses those
  // at the door, so a row like it means the vocabulary changed under rows already written, and
  // dropping it would hide exactly that.
  const names = new Set<string>([...VOCABULARY, ...declared.keys()])
  const shares = [...names].map((intent) => {
    const count = declared.get(intent) ?? 0
    return { intent, count, share: count / total }
  })

  // Count descending, then name. The report is read by eye to spot a skew, and two reports whose
  // rows moved for no reason cannot be compared.
  shares.sort((a, b) => b.count - a.count || a.intent.localeCompare(b.intent))

  return { since, total, shares, refused: refusedRows(entries), truncated }
}

function refusedRows(entries: readonly AuditEntry[]): RefusedIntent[] {
  const rows = [...tally(entries, REFUSED_ACTION)].map(([intent, count]) => ({ intent, count }))
  rows.sort((a, b) => b.count - a.count || a.intent.localeCompare(b.intent))
  return rows
}

/** The completed tool calls of one intent, per tool class (`UC-KNOW-19`). */
export interface ToolMix {
  intent: string
  counts: Record<ToolClass, number>
}

export interface ToolMixReport {
  since: string
  mixes: ToolMix[]
  /** As `IntentDistribution.truncated`: the read was cut off, so the sums are a floor. */
  truncated: boolean
}

/**
 * The tool mix per declared intent: the `tool.mix` observations summed by intent, in intent order.
 * Rows of other actions or observations, and counts that are not non-negative integers, are ignored.
 */
export function toolMix(entries: readonly AuditEntry[]): ToolMix[] {
  const byIntent = new Map<string, Record<ToolClass, number>>()
  for (const entry of entries) {
    if (entry.action !== OBSERVATION_ACTION) continue
    const detail = entry.detail as { observation?: unknown; mix?: unknown } | undefined
    if (detail?.observation !== 'tool.mix') continue
    const intent = intentOf(entry)
    if (intent === null || typeof detail.mix !== 'object' || detail.mix === null) continue
    const counts = byIntent.get(intent) ?? { read: 0, write: 0, execute: 0 }
    for (const toolClass of TOOL_CLASSES) {
      const n = (detail.mix as Record<string, unknown>)[toolClass]
      if (Number.isInteger(n) && (n as number) >= 0) counts[toolClass] += n as number
    }
    byIntent.set(intent, counts)
  }
  return [...byIntent.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([intent, counts]) => ({ intent, counts }))
}
