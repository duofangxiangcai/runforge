// Two defects of the same async lifetime, and the one place that answers both.
//
// 1. **A stale async result is applied after its context changed.** An operator clicking through
//    rows faster than the network answers, or dismissing a dialog during a read, lets the older
//    response land on top of the newer one -- or resurrect what a close already cleared.
//    `frontend/src/stores/workflow.ts` has done this correctly by hand since it was written
//    (`detailRequestId` / `runEventsRequestId`, with the comment that names the failure). This
//    module is that guard, extracted, so the other call sites are one thing rather than twenty
//    copies of it.
//
// 2. **An async failure has no visible surface.** The same stores catch and set `error` in their
//    read actions and let their write actions reject into nothing. `settle()` returns the failure
//    as a VALUE, so a caller that ignores it has to ignore something the type system handed it,
//    rather than merely omit a `catch`.
//
// The two interact, and the interaction is the reason they share a file. A superseded request that
// REJECTS must not set the error slot -- the view it belonged to is gone, and painting a live view
// with a dead request's failure is the same bug as painting it with a dead request's data. But it
// must not vanish either, or the stale-result guard becomes a way of swallowing genuine failures.
// So a superseded rejection is reported through `reportSupersededFailure` (the "logged rejection"
// arm of invariant 2) and returned as `superseded`, never as `failed`.

/** Issued by `RequestSequence.begin()`. Opaque on purpose -- only the sequence may read it. */
export type RequestToken = number

export interface RequestSequence {
  /** Starts a request and supersedes whatever was in flight. The token is current until the next
   *  `begin()` or `cancel()`. */
  begin(): RequestToken
  /** True while `token` names the most recently issued request. */
  isCurrent(token: RequestToken): boolean
  /** Supersedes what is in flight without starting anything -- what a dialog close needs, so a read
   *  still in flight cannot fill a dialog the user already dismissed. */
  cancel(): void
}

/**
 * A monotonic request sequence. Tokens are never reused, so a token from a superseded request can
 * never compare current again, whatever order the responses arrive in.
 *
 * Module scope is the right scope for a store's sequence: a Pinia option store is a singleton, the
 * counter is not serializable state, and monotonicity makes sharing it across store instances (as
 * tests do, one pinia per test) harmless. Component scope -- a `const` in `<script setup>` -- gives
 * one sequence per instance, which is what a component wants.
 */
export function createRequestSequence(): RequestSequence {
  let current: RequestToken = 0
  return {
    begin: () => ++current,
    isCurrent: (token: RequestToken) => token === current,
    cancel: () => {
      current += 1
    },
  }
}

/**
 * What an awaited operation did. `failed` carries a message the caller can put straight into an
 * error slot; `superseded` means the answer is no longer about anything on screen.
 */
export type Settled<T> =
  | { status: 'ok'; value: T }
  | { status: 'failed'; message: string; error: unknown }
  | { status: 'superseded' }

/** What `settle()` returns: the same thing minus the outcome only a guard can produce. */
export type SettledNow<T> = Exclude<Settled<T>, { status: 'superseded' }>

/** The message an error should be shown as. Anything that is not an `Error` gets `fallback`, not
 *  `String(e)`: `[object Object]` on a page is worse than a sentence that at least says what failed. */
export function failureMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

/**
 * Where a superseded request's rejection goes. Not the error slot (see the note at the top of the
 * file) and not nowhere. Replaceable so a test can assert it was called rather than read a console.
 */
let reporter: (context: string, error: unknown) => void = (context, error) => {
  console.warn(`[superseded] ${context}`, error)
}

export function reportSupersededFailure(context: string, error: unknown): void {
  reporter(context, error)
}

/**
 * Test seam. Returns the previous reporter so a spec can put it back.
 * @public test-support: imported by asyncGuard.spec.ts
 */
export function setSupersededFailureReporter(
  next: (context: string, error: unknown) => void,
): (context: string, error: unknown) => void {
  const previous = reporter
  reporter = next
  return previous
}

/**
 * Runs `op` and returns its outcome as a value. No sequence: every rejection is `failed`, and the
 * caller decides which slot it lands in.
 */
export async function settle<T>(op: () => Promise<T>, fallback: string): Promise<SettledNow<T>> {
  try {
    return { status: 'ok', value: await op() }
  } catch (error) {
    return { status: 'failed', message: failureMessage(error, fallback), error }
  }
}

/**
 * Runs `op`, records a failure through `record`, and RETHROWS it unchanged.
 *
 * This is the form for a store action whose caller already reacts to the rejection -- a dialog that
 * keeps itself open, a view that toasts the message. Those callers are a visible surface and must
 * keep working, so the rejection still propagates; what changes is that the store's own error slot
 * stops being the one place that never hears about it. A caller that discards the promise (`void
 * store.write()`) is the case this does NOT rescue: that call site has to handle its own rejection,
 * because nothing else can.
 */
export async function surfaced<T>(
  op: () => Promise<T>,
  fallback: string,
  record: (message: string, error: unknown) => void,
): Promise<T> {
  try {
    return await op()
  } catch (error) {
    record(failureMessage(error, fallback), error)
    throw error
  }
}

/**
 * Ends a promise chain at a call site that has NO caller to reject into -- an `onMounted`, a click
 * handler, the `void store.load()` shape. The action it calls has already recorded the message in
 * the slot the page renders (that is what `surfaced` is for), so this drops the rejection and
 * nothing else; without it the same failure is also an unhandled rejection.
 *
 * It takes `unknown` and normalises through `Promise.resolve` deliberately. A store action stubbed
 * in a component test routinely returns nothing at all, and the one line whose entire job is to
 * swallow a rejection must not become the line that throws.
 */
export function detach(result: unknown): void {
  void Promise.resolve(result).catch(() => undefined)
}

/**
 * The primitive the other two are written in terms of: run `op`, and apply its outcome only while
 * `stillCurrent()` says the context that asked for it is still there.
 *
 * Most sites' context is "no newer request has started", which is what a `RequestSequence` counts --
 * use `settleLatest` for those. This form exists for the sites whose context is something else that
 * can go away: a terminal tab still being open, a dialog still holding the attempt it was opened for.
 * Same invariant, different currency.
 *
 * `fallback` doubles as the report context, which is why it reads as a sentence about the operation.
 */
export async function settleWhile<T>(
  stillCurrent: () => boolean,
  op: () => Promise<T>,
  fallback: string,
): Promise<Settled<T>> {
  try {
    const value = await op()
    if (!stillCurrent()) return { status: 'superseded' }
    return { status: 'ok', value }
  } catch (error) {
    if (!stillCurrent()) {
      reportSupersededFailure(fallback, error)
      return { status: 'superseded' }
    }
    return { status: 'failed', message: failureMessage(error, fallback), error }
  }
}

/**
 * Runs `op` as the newest request on `sequence`. If a newer request (or a `cancel()`) started while
 * it was in flight, the outcome is `superseded` whether it resolved or rejected -- and a rejection
 * is reported, so the failure is still on the record.
 */
export function settleLatest<T>(
  sequence: RequestSequence,
  op: () => Promise<T>,
  fallback: string,
): Promise<Settled<T>> {
  const token = sequence.begin()
  return settleWhile(() => sequence.isCurrent(token), op, fallback)
}

/**
 * The same guard for an operation whose token has to be taken BEFORE the call is built -- a watcher
 * that clears state on entry, or an action that needs the token in its own `finally`.
 */
export function settleToken<T>(
  sequence: RequestSequence,
  token: RequestToken,
  op: () => Promise<T>,
  fallback: string,
): Promise<Settled<T>> {
  return settleWhile(() => sequence.isCurrent(token), op, fallback)
}
