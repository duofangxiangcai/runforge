// Test-only helper for suites that have to wait for something a promise chain will do on its own.
//
// The shape this replaces was a turn count — `for (let i = 0; i < 1000 && !parked; i++) await new
// Promise(setImmediate)` — copied into four station-0 specs. A turn count is not a duration. On an
// idle machine 1000 turns is a couple of milliseconds and the loop is generous; on a loaded runner a
// turn costs milliseconds, the loop outlives jest's own 5000 ms timeout, and the suite reports a
// timeout on the test rather than the assertion the test was written to make. Pipeline 6827 failed
// exactly that way (`UC-DEV-10 · The view marks the named spec and lists the rest`, job 26211) on a
// run that also SIGKILLed a worker, while the same suite was green locally five times in a row.
//
// So the budget here is wall-clock, and it is deliberately under jest's: a condition that never
// holds fails as a stated failure to reach it, naming what was waited for and for how long, instead
// of as a hang with no diagnosis.
//
// `setImmediate` rather than a timer, for the waiting itself: it yields the whole event loop — so
// pending I/O and pending timers both get their turn — and it comes back as soon as the loop is
// clear, which is what makes the ordinary case cost microseconds rather than a polling interval.
// The spin only becomes a spin on the path that is about to fail the test anyway.
const DEFAULT_BUDGET_MS = 2_000

export async function waitUntil(
  condition: () => boolean,
  what: string,
  budgetMs: number = DEFAULT_BUDGET_MS,
): Promise<void> {
  // Checked before the first yield on purpose: a condition that already holds must not depend on
  // the event loop turning, or a caller with nothing pending waits for something that will never
  // come.
  if (condition()) return
  const deadline = Date.now() + budgetMs
  for (;;) {
    await new Promise((resolve) => setImmediate(resolve))
    if (condition()) return
    if (Date.now() >= deadline) {
      throw new Error(`waited ${budgetMs}ms and ${what} never happened`)
    }
  }
}
