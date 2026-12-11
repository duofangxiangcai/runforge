// S0 `spec` Checks (PKD §6.3), ported from the old station-0 pre-panel and version invariant. Every
// Check reads the compiled spec bundle (the Check's artifacts, or a pkd.artifact@1 fact) and facts;
// none touches a store.
import type { CheckManifest, CheckPlugin, CheckResult } from '../../../visit/ph/sdk'
import {
  artifactBody,
  checkParams,
  contentOf,
  fact,
  manifestOf,
  numParam,
  verdict,
  type RedSpec,
} from '../../lib/plugin'
import type { Projection } from '../shared/spec/projection'
import { SPEC_BUNDLE, type SpecBundle } from './compiler'
import { prePanelCheck } from './lib/checks'
import { checkVersions } from './lib/version'

const m = (id: string) => manifestOf<CheckManifest>(id)
const FAULT = 'spec'

const noBundle = (): CheckResult => ({
  kind: 'notRun',
  reason: 'unparsable',
  detail: { message: `no ${SPEC_BUNDLE} artifact reached the check` },
})

type LedgerFact = { name?: string; entries: Array<{ key?: string; payload?: unknown }> }
type AcceptedSpec = { id: string; version: number; bodyHash: string }

/** The accepted set as the version check reads it, or null while nothing was accepted. */
export function acceptedProjection(ledger: LedgerFact | null): Projection | null {
  const specs: AcceptedSpec[] = []
  for (const e of ledger?.entries ?? []) {
    const p = e.payload as { specs?: AcceptedSpec[] } | null
    for (const s of p?.specs ?? [])
      if (typeof s?.id === 'string')
        specs.push({ id: s.id, version: s.version, bodyHash: s.bodyHash })
  }
  return specs.length === 0 ? null : { workOrder: '', round: 0, specs, useCases: [], edgeCases: [] }
}

// F-145: an accepted spec does not change without a new version, nor its version without a change.
export const SPEC_VERSION_INVARIANT: CheckPlugin = {
  manifest: m('pkd/check/spec-version-invariant'),
  evaluate(input) {
    const set = artifactBody<SpecBundle>(input, SPEC_BUNDLE)
    if (!set) return noBundle()
    const v = checkVersions(
      set,
      acceptedProjection(contentOf<LedgerFact>(input.facts, 'core.ledger@1')),
    )
    const reds: RedSpec[] = v.red
      ? v.causes.map((c) => ({
          category: `version:${c.kind}`,
          path: c.specId,
          title: `${c.specId}: ${c.kind}`,
          detail:
            c.kind === 'no-version'
              ? `${c.specId} declares Version: 0; versions start at 1`
              : c.kind === 'text-changed-version-same'
                ? `${c.specId} changed its text without raising its version`
                : `${c.specId} raised its version without changing its text`,
          reproduction: {
            kind: 'citation',
            artifact: SPEC_BUNDLE,
            path: c.specId,
            quote: `Version: ${set.specs.find((s) => s.id === c.specId)?.version ?? '?'}`,
          },
        }))
      : []
    return verdict(this.manifest.id, FAULT, reds)
  },
}

// F-145: the four-part structure, EARS shape, traceability and literal pairs (UC-S0-5).
export const SPEC_STRUCTURE: CheckPlugin = {
  manifest: m('pkd/check/spec-structure'),
  evaluate(input) {
    const set = artifactBody<SpecBundle>(input, SPEC_BUNDLE)
    if (!set) return noBundle()
    const repos =
      set.repositories && set.repositories.home
        ? { proposed: set.repositories.proposed, home: set.repositories.home }
        : undefined
    const r = prePanelCheck(set, repos)
    const reds: RedSpec[] = r.red.flatMap((cause) => {
      const where = r.specIds[cause]
      return (where && where.length > 0 ? where : ['spec bundle']).map((at) => ({
        category: `structure:${cause}`,
        path: at,
        title: `${cause} (${at})`,
        reproduction: { kind: 'citation' as const, artifact: SPEC_BUNDLE, path: at, quote: cause },
      }))
    })
    // Over-length sentences and current-behaviour statements are facts for the panel, never red.
    const advisory: RedSpec[] = r.findings.map((f) => ({
      category: `structure:${f.kind}`,
      path: f.specId,
      title: `${f.kind} (${f.specId})`,
      detail: f.sentence,
      reproduction: {
        kind: 'citation',
        artifact: SPEC_BUNDLE,
        path: f.specId,
        quote: f.sentence.slice(0, 200) || f.kind,
      },
    }))
    return verdict(this.manifest.id, FAULT, reds, [], { advisory })
  },
}

// K-314, C12: over the use-case budget the round goes straight to the gate, no panel.
export const USE_CASE_BUDGET: CheckPlugin = {
  manifest: m('pkd/check/use-case-budget'),
  evaluate(input) {
    const set = artifactBody<SpecBundle>(input, SPEC_BUNDLE)
    if (!set) return noBundle()
    const max = numParam(checkParams(input), 'maxCases') ?? 40
    const n = set.useCases.length
    if (n <= max) return verdict(this.manifest.id, FAULT, [])
    const why = `${n} use cases over the budget of ${max}`
    return verdict(
      this.manifest.id,
      FAULT,
      [
        {
          category: 'use-case-budget',
          title: why,
          reproduction: { kind: 'steps', steps: ['count the use-case list entries', why] },
        },
      ],
      [],
      { escalate: { why } },
    )
  },
}

type JournalFact = {
  entries?: Array<{ seq?: number; kind?: string; body?: Record<string, unknown> }>
}
const fingerprintOf = (b: Record<string, unknown> | undefined): string =>
  typeof b?.fingerprint === 'string'
    ? b.fingerprint
    : String(b?.question ?? b?.text ?? '')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim()
const isSearch = (e: { kind?: string; body?: Record<string, unknown> }): boolean =>
  (e.kind === 'progress' || e.kind === 'note') &&
  (e.body?.kind === 'search' || typeof e.body?.search === 'string')

/** Questions asked again, and whether a fresh search came between (K-316). */
export function repeatQuestions(
  journal: JournalFact | null,
): Array<{ fingerprint: string; count: number; withoutSearch: number }> {
  const seen = new Map<string, { count: number; withoutSearch: number; searchedSince: boolean }>()
  for (const e of journal?.entries ?? []) {
    if (isSearch(e)) {
      for (const s of seen.values()) s.searchedSince = true
      continue
    }
    if (e.kind !== 'question') continue
    const fp = fingerprintOf(e.body)
    if (!fp) continue
    const s = seen.get(fp)
    if (!s) seen.set(fp, { count: 1, withoutSearch: 0, searchedSince: false })
    else {
      s.count++
      if (!s.searchedSince) s.withoutSearch++
      s.searchedSince = false
    }
  }
  return [...seen]
    .filter(([, s]) => s.count > 1)
    .map(([fingerprint, s]) => ({ fingerprint, count: s.count, withoutSearch: s.withoutSearch }))
}

// K-316, F-155: an observable event and the repeat count as a fact; never red.
export const RE_ASK_SEARCH: CheckPlugin = {
  manifest: m('pkd/check/re-ask-search'),
  evaluate(input) {
    const repeats = repeatQuestions(contentOf<JournalFact>(input.facts, 'core.journal@1'))
    return verdict(this.manifest.id, FAULT, [], [fact('pkd.repeat-question@1', { repeats })])
  },
}

type ReentryFact = { acceptedSpecs?: Array<{ payload?: unknown }> }

// K-315, F-151: which accepted specs this round changed, reported downstream as a fact.
export const SPEC_COLLATERAL: CheckPlugin = {
  manifest: m('pkd/check/spec-collateral'),
  evaluate(input) {
    const set = artifactBody<SpecBundle>(input, SPEC_BUNDLE)
    if (!set) return noBundle()
    const re = input.facts.get('pkd.reentry@1')
    if (re.state !== 'content')
      return verdict(
        this.manifest.id,
        FAULT,
        [],
        [{ state: 'notApplicable', type: 'pkd.collateral@1' }],
      )
    const accepted = acceptedProjection({ entries: (re.value as ReentryFact).acceptedSpecs ?? [] })
    const before = new Map((accepted?.specs ?? []).map((s) => [s.id, s]))
    const changed = set.specs
      .filter((s) => before.has(s.id) && before.get(s.id)!.bodyHash !== s.bodyHash)
      .map((s) => ({ id: s.id, from: before.get(s.id)!.version, to: s.version }))
    const added = set.specs.filter((s) => !before.has(s.id)).map((s) => s.id)
    const removed = [...before.keys()].filter((id) => !set.specs.some((s) => s.id === id))
    return verdict(
      this.manifest.id,
      FAULT,
      [],
      [fact('pkd.collateral@1', { changed, added, removed })],
    )
  },
}

export const S0_CHECKS: CheckPlugin[] = [
  SPEC_VERSION_INVARIANT,
  SPEC_STRUCTURE,
  USE_CASE_BUDGET,
  RE_ASK_SEARCH,
  SPEC_COLLATERAL,
]
