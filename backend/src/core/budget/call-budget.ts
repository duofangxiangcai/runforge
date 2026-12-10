import { AsyncLocalStorage } from 'node:async_hooks'

const HOUR_MS = 3_600_000

export type Charge = 'ok' | 'over-soft' | 'over-hard'

// Who is asking, so polling cannot starve the reads a run's next step waits on. `background` is
// everything nobody marked: the sweep's passes and the hold poll that repeats them every 45 s, which
// a refusal only delays by a pass. `critical` is a one-off read a run cannot go on without; refused,
// it cost a blocked run, a description never written and a re-entry that rebuilt every module
// (JobRun 52, 2026-11-03, where the hold poll alone held the window at the hard line). The critical
// reads, and nothing else:
//
// - the peer heads at dispatch (`workflow/engine/station-actions.ts`),
// - at review entry, the merge request lookup, the plan's sibling merge requests and the changed
//   paths for its description (`workflow/bff/mr-publisher.ts`), and the review material
//   (`workflow/bff/review-entry.service.ts`), each on the visit's first try only (`FirstTryCritical`),
// - at a station-2 entry, the module branches and the integration ref of the reuse plan and the target
//   head of the baseline reuse (`harness/station2/orchestrate/baseline-reuse.ts`),
// - the CI lint before station 2 publishes (`harness/station2/orchestrate/station2.orchestrator.ts`).
//
// One-off means once per visit in effect: a read that a later tick repeats because the first did not
// settle is polling again, and is background.
export type CallPriority = 'background' | 'critical'

// Carried through awaits, so a mark made at the call site reaches the budgeted port's proxy, however
// many layers sit between them, without one more argument on every port method. Read there and only
// there (`withBudget`, `workflow/triggers/budgeted-port.ts`): `CallBudget` takes the priority as an
// argument, because it also counts what the MCP attempt ledger serves, which knows nothing of it.
const priority = new AsyncLocalStorage<CallPriority>()

/** Runs `work` with every budgeted call it makes counted as critical. */
export function asCriticalCall<T>(work: () => Promise<T>): Promise<T> {
  return priority.run('critical', work)
}

/**
 * Runs `work` with every budgeted call it makes counted as background, also inside an
 * `asCriticalCall`: for work detached from a critical call that would otherwise carry the mark with
 * it for as long as it runs (the review entry's assembly).
 */
export function asBackgroundCall<T>(work: () => Promise<T>): Promise<T> {
  return priority.run('background', work)
}

/** The priority of the calls made here: `background` unless an `asCriticalCall` encloses them. */
export function callPriority(): CallPriority {
  return priority.getStore() ?? 'background'
}

/**
 * What the budgeted port (`workflow/triggers/budgeted-port.ts`) throws for a call it refuses. A
 * refusal is the window being full, not the read failing: the caller waits for the window instead of
 * acting on a fault that does not exist. Recognised by its class (`isCallBudgetRefusal`), so its
 * words can change without turning a refusal back into a fault that blocks a run (JobRun 53).
 */
export class CallBudgetRefused extends Error {
  constructor(
    readonly inWindow: number,
    readonly call: string,
  ) {
    super(
      `Sweep call budget exceeded (${inWindow} calls in the last hour); ` +
        `refusing ${call} until the window clears`,
    )
    this.name = 'CallBudgetRefused'
  }
}

/** Whether `err`, or an error it was caused by, is a refusal of the call budget. */
export function isCallBudgetRefusal(err: unknown): boolean {
  for (let at = err, depth = 0; at instanceof Error && depth < 5; at = at.cause, depth++) {
    if (at instanceof CallBudgetRefused) return true
  }
  return false
}

// UC-HARN-11. Under mocks every call was free; against real systems every call costs. This counts
// them in a rolling hour.
//
// A ceiling with an alarm, not a quota. A pass makes a ticket read, a deploy read and a GitLab read
// PER REPOSITORY in scope, so the calls per hour scale with the work orders in flight — there is no
// number to derive from first principles, and one fitted to today's handful of JobRuns would be
// wrong on the first busy week in the direction that matters: refusing real calls. So the soft line
// reports and lets the call through, and only a hard multiple of it refuses. The number is
// provisional and M9 re-fits it; the shape is what keeps a wrong number from becoming an outage.
//
// A rolling window rather than a calendar hour: a fixed bucket lets a caller spend the whole budget
// in the last second of one hour and all of it again in the first second of the next.
//
// Three ways to count, and picking the wrong one is an off-by-one ceiling that no test catches:
// `charge` when the call has already been made — the crossing call was served; `tryCharge` when the
// call is refused if it would cross — the crossing call is not served; `peek` to ask the question
// without spending anything.
//
// One window, two lines. A background call is refused past the hard line; a critical one (the
// `priority` argument, which every method takes and which defaults to `background`) only past one
// more soft line above it. Polling stops at the hard line, so that
// reserve is left to the one-off reads whatever the poll spent, and they are still counted, so the
// soft alarm and the hard line keep describing everything that was called.
export class CallBudget {
  private readonly at: number[] = []

  constructor(
    private readonly softPerHour: number,
    private readonly hardMultiple: number,
    private readonly now: () => number = Date.now,
  ) {}

  charge(priority: CallPriority = 'background'): Charge {
    const at = this.now()
    this.forget(at)
    this.at.push(at)
    return this.verdict(priority)
  }

  // Charge, but keep nothing for a call that will not be made. A caller that must refuse BEFORE
  // running the call cannot use `charge()` for the decision: the refused call would stay in the
  // window, and the refusals would then hold the window above the ceiling long after the real
  // calls stopped — the block would outlast what caused it and only a quiet hour would clear it.
  //
  // The boundary is deliberately the one `charge()` draws, not the one `peek()` draws: the verdict
  // is what this call WOULD get if it went through, so the first call refused is still the first
  // one past the ceiling rather than the one after it.
  tryCharge(priority: CallPriority = 'background'): Charge {
    const at = this.now()
    this.forget(at)
    this.at.push(at)
    const verdict = this.verdict(priority)
    // Nothing mutates `at` between the push and this pop — `forget` already ran, `verdict` is
    // pure, and there is no await — so this pops the timestamp pushed three lines above.
    if (verdict === 'over-hard') this.at.pop()
    return verdict
  }

  // The same verdict WITHOUT spending anything. A caller that has to refuse a call BEFORE running it
  // cannot use `charge()` to ask the question: charging to find out would count the very call it is
  // about to refuse, and every check would push the window further out.
  //
  // It still forgets what fell out of the hour, and that is the load-bearing half: a caller that went
  // quiet for an hour would otherwise keep reading `over-hard` off timestamps no longer in the
  // window, and a refusal armed by this verdict would never lift.
  peek(priority: CallPriority = 'background'): Charge {
    this.forget(this.now())
    return this.verdict(priority)
  }

  private forget(at: number): void {
    while (this.at.length > 0 && at - this.at[0] >= HOUR_MS) this.at.shift()
  }

  private verdict(priority: CallPriority): Charge {
    // Zero disables the guard outright rather than making every call over budget the moment the
    // process starts — that reads as a broken deployment, not as a switched-off limit.
    if (this.softPerHour <= 0) return 'ok'
    const reserve = priority === 'critical' ? this.softPerHour : 0
    if (this.at.length > this.softPerHour * this.hardMultiple + reserve) return 'over-hard'
    if (this.at.length > this.softPerHour) return 'over-soft'
    return 'ok'
  }

  get inWindow(): number {
    return this.at.length
  }
}
