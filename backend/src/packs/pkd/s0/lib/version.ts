import type { ArtifactSet } from '../../shared/spec/artifact-set'
import type { Projection } from '../../shared/spec/projection'
import { bodyHashOf } from '../../shared/spec/parse'

/**
 * Station 0 can re-open a spec while later stations are still running, and station 3 judges a
 * module against the spec text its contract recorded. A spec whose text changes without a new
 * version makes every later verdict built on that contract false, silently. This module is the
 * invariant that catches it before the panel is ever asked to review the round.
 *
 * `bodyHash` (see ../compile/artifact-set.ts) already excludes the version line by construction,
 * so it answers "did the text change" on its own — comparing it never needs the version, and the
 * version is compared on its own. Mixing the two into one comparison is exactly the bug this
 * module exists to avoid: it would read every version raise as a text change.
 */

/**
 * One spec's problem: `specId` plus which of the three ways a round's version bookkeeping can be
 * wrong.
 *
 * - `no-version` — the spec declares `Version: 0`. Versions start at 1, so 0 reads as not yet
 *   versioned; a spec file with no `Version:` line at all never gets here, because `compile`
 *   refuses it as `unparseable-spec`.
 * - `text-changed-version-same` — the body changed but the version did not: a spec whose text
 *   moved without a new version, so a contract recorded against the old text is now stale.
 * - `version-changed-text-same` — the version moved but the body did not: a version raised for no
 *   textual reason, which is just as misleading to a reader who trusts the version to track text.
 */
export interface VersionCause {
  specId: string
  kind: 'no-version' | 'text-changed-version-same' | 'version-changed-text-same'
}

// Exactly two keys on the red branch — no waiver, force or override field. One claim in
// uc-s0-3.spec.ts asserts this shape directly.
export type VersionVerdict = { red: false } | { red: true; causes: VersionCause[] }

/**
 * The reference a round's versions are compared against: the work order's accepted set, as the
 * version check reads it (id, version, body hash), or `null` while no set was accepted.
 *
 * Not the previous compiled round. Before the first acceptance no later station has recorded a
 * contract against any text, so a version raised between two unaccepted rounds protects nothing and
 * only counts rounds: on the 2026-10-14 live run of ticket 119 (JobRun 14) two rounds were returned
 * on it and station 1 met the specs at version 4. Every spec stays at version 1 until the first
 * acceptance, and from then on the rule holds against what was accepted.
 */
export function acceptedReference(
  workOrder: string,
  accepted: { specs: ReadonlyArray<{ id: string; version: number; body: string }> } | null,
): Projection | null {
  if (accepted === null) return null
  return {
    workOrder,
    round: 0,
    specs: accepted.specs.map((s) => ({
      id: s.id,
      version: s.version,
      bodyHash: bodyHashOf(s.body),
    })),
    useCases: [],
    edgeCases: [],
  }
}

/**
 * Checks the round's specs against the reference `acceptedReference` builds.
 *
 * A spec absent from `previous` is a new spec: the text and version comparison does not apply to
 * it, since there is nothing to compare it to yet. It is still `no-version` when it declares
 * version 0, like every other spec. `previous` of `null` is a work order with no accepted set: the
 * only cause reachable there is `no-version`, since there is no accepted text or version to
 * compare against.
 */
export function checkVersions(set: ArtifactSet, previous: Projection | null): VersionVerdict {
  const causes: VersionCause[] = []
  // Indexed once rather than searched per spec. The first entry of an id wins, as `find` did; a
  // duplicate spec ID is the pre-panel stage's red (`duplicate-spec-id`), not this check's.
  const previousById = new Map<string, Projection['specs'][number]>()
  for (const spec of previous?.specs ?? []) {
    if (!previousById.has(spec.id)) previousById.set(spec.id, spec)
  }

  for (const spec of set.specs) {
    if (spec.version === 0) {
      causes.push({ specId: spec.id, kind: 'no-version' })
      continue
    }

    const previousSpec = previousById.get(spec.id)
    if (previousSpec === undefined) continue // new spec: nothing to compare against yet

    const versionChanged = spec.version !== previousSpec.version
    const textChanged = spec.bodyHash !== previousSpec.bodyHash

    if (!versionChanged && textChanged) {
      causes.push({ specId: spec.id, kind: 'text-changed-version-same' })
    } else if (versionChanged && !textChanged) {
      causes.push({ specId: spec.id, kind: 'version-changed-text-same' })
    }
  }

  return causes.length > 0 ? { red: true, causes } : { red: false }
}
