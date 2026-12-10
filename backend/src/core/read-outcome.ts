/**
 * A read whose failure is spelled differently from its empty success.
 *
 * This is the generic form of an idiom this repository already writes by hand wherever the
 * distinction was reasoned about: `Residual` (`harness/station4/residual.ts`), `VerifiedIds`
 * (`harness/station4/mount/station4-input.ts`), `NotCaptured`
 * (`harness/station3/evidence/visual/visual.ts`) and `PlatformRead`
 * (`harness/station4/approval/upgrade.ts`) are all the same shape for the same reason: a bare
 * `T | null`, a bare `T[]` or a bare `undefined` cannot tell "the read found nothing" from "the
 * read failed", and on the way to a caller the second reads as the first.
 *
 * Those four stay as they are — each names its own states in its own vocabulary, which is worth
 * more at the call site than a shared generic. This type is for the readers that had no union at
 * all and were returning `[]`, `{}` or `undefined` out of a `catch`.
 *
 * `reason` is a string literal union per reader, never a free `string`, so the caller can switch
 * over the failures it knows about and `tsc` fails when a new one is added.
 */
export type ReadOutcome<T, R extends string> = { ok: true; value: T } | { ok: false; reason: R }

export function readOk<T>(value: T): { ok: true; value: T } {
  return { ok: true, value }
}

export function readFailed<R extends string>(reason: R): { ok: false; reason: R } {
  return { ok: false, reason }
}
