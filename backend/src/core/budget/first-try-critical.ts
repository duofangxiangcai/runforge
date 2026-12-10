import { asCriticalCall, isCallBudgetRefusal } from './call-budget'

/** Runs one read of a try, with the priority the try was given. */
export type TryReader = <T>(work: () => Promise<T>) => Promise<T>

/**
 * The first try per key is a one-off and critical in the sweep's call budget; every later try of the
 * same key is polling again, and background. Shared by the review entry's reads (the merge request in
 * `workflow/bff/mr-publisher.ts`, the material in `workflow/bff/review-entry.service.ts`), which a
 * tick of the hold poll repeats while the visit does not settle: a stuck visit must not poll out the
 * reserve the one-off reads are kept (JobRun 52, 2026-11-03).
 *
 * - A try spends the first only once it makes a read: one that stopped before (no qa attempt yet,
 *   waiting for the review) leaves it to the next.
 * - A critical read the budget refused (`isCallBudgetRefusal`, also as a cause) did not happen, and
 *   was not charged: the next try is the first again. Any other failure spends it.
 * - `forget` drops a key once its visit completed, so the set holds the visits in progress only.
 *
 * In process: a restart costs one more critical try per visit in progress.
 */
export class FirstTryCritical {
  private readonly tried = new Set<string>()

  /** How one try for `key` reads; decided at its first read, and kept for the rest of the try. */
  reader(key: string): TryReader {
    let critical: boolean | undefined
    return async <T>(work: () => Promise<T>): Promise<T> => {
      if (critical === undefined) {
        critical = !this.tried.has(key)
        this.tried.add(key)
      }
      if (!critical) return work()
      try {
        return await asCriticalCall(work)
      } catch (err) {
        if (isCallBudgetRefusal(err)) this.tried.delete(key)
        throw err
      }
    }
  }

  /** The visit behind `key` completed: nothing of it is kept. */
  forget(key: string): void {
    this.tried.delete(key)
  }

  /** How many keys are kept, for the spec that pins that a completed visit leaves nothing behind. */
  get size(): number {
    return this.tried.size
  }
}
