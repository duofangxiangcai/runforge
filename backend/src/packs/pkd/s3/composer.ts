// S3 Composer (PKD §6.5, K-214, F-191, X-004): the gating reds over the Verdicts, with reds from a
// quarantined source, a recorded false positive or a recorded flake demoted to advisory. A failed
// Attempt whose every gating red was demoted flips to passed. Ledger facts that failed never reach
// here (PH propagates them), so a demotion never rests on a ledger read as empty.
import type {
  ComposerManifest,
  ComposerPlugin,
  Conclusion,
  FactBag,
  Finding,
  Red,
  Verdict,
} from '../../../visit/ph/sdk'
import { manifestOf } from '../../lib/plugin'
import { isOpen, ledgerEntries, type LedgerEntryFact } from './lib/facts'

type Demotion = Conclusion['demotions'][number]

const payloadStr = (e: LedgerEntryFact, k: string): string | null =>
  typeof e.payload[k] === 'string' ? (e.payload[k] as string) : null

/** Why a gating red is demoted, or null. Quarantine is by source; false positive by finding ref; flake by test. */
export function demotionOf(f: Finding, facts: FactBag): Demotion | null {
  const q = ledgerEntries(facts, 'quarantine').find(
    (e) =>
      isOpen(e) &&
      e.payload.quarantined !== false &&
      (payloadStr(e, 'source') ?? e.key) === f.source,
  )
  if (q)
    return { findingRef: f.ref, basis: 'quarantined-source', ledgerEntry: `quarantine:${q.key}` }
  const fp = ledgerEntries(facts, 'false-positive').find(
    (e) => isOpen(e) && (payloadStr(e, 'finding') === f.ref || e.key.endsWith(f.ref)),
  )
  if (fp)
    return { findingRef: f.ref, basis: 'false-positive', ledgerEntry: `false-positive:${fp.key}` }
  const test = f.locus?.path ?? null
  const flake = test
    ? ledgerEntries(facts, 'flake').find(
        (e) => isOpen(e) && (payloadStr(e, 'test') ?? e.key) === test,
      )
    : undefined
  if (flake) return { findingRef: f.ref, basis: 'flake', ledgerEntry: `flake:${flake.key}` }
  return null
}

export function composeQa(
  verdicts: readonly Verdict[],
  facts: FactBag,
  attempts: ReadonlyArray<{ id: string; unit: string; state: 'passed' | 'failed' }>,
): Conclusion {
  const reds: Red[] = []
  const advisory: Finding[] = []
  const questions: Finding[] = []
  const demotions: Demotion[] = []
  const demotedUnits = new Set<string>()
  for (const v of verdicts) {
    for (const f of v.findings) {
      if (f.kind === 'question') questions.push(f)
      else if (v.force === 'advisory' || v.outcome !== 'red') advisory.push(f)
      else {
        const d = f.severity === 'minor' ? null : demotionOf(f, facts)
        if (d) {
          demotions.push(d)
          advisory.push(f)
          demotedUnits.add(f.locus?.unit ?? '')
        } else reds.push({ gateId: v.gateId, finding: f, unit: f.locus?.unit ?? null })
      }
    }
  }
  const redUnits = new Set(reds.map((r) => r.unit ?? ''))
  const flippedAttempts = attempts
    .filter(
      (a) =>
        a.state === 'failed' &&
        demotions.length > 0 &&
        !redUnits.has(a.unit) &&
        !redUnits.has('') &&
        (demotedUnits.has(a.unit) || demotedUnits.has('')),
    )
    .map((a) => a.id)
  return { passed: reds.length === 0, reds, advisory, questions, demotions, flippedAttempts }
}

export const QA_COMPOSER: ComposerPlugin = {
  manifest: manifestOf<ComposerManifest>('pkd/composer/qa'),
  compose({ verdicts, facts, attempts }) {
    return { kind: 'concluded', conclusion: composeQa(verdicts, facts, attempts) }
  },
}
