import { CallBudget, type Charge } from '../../core/budget/call-budget'

// How many attempts may hold a budget at once. Generous against real use — the harness runs one or
// two attempts concurrently, the same figure MAX_MCP_SESSIONS is sized against — and small enough
// that a process that never sees a DELETE cannot grow without bound.
export const MAX_LEDGER_ATTEMPTS = 64

// UC-HARN-11's third scenario. One rolling budget per attempt id, so an agent that loops spends only
// its own.
//
// FIFO eviction, deliberately not LRU: an LRU promotes on every charge, which would let the attempt
// spending the most decide what stays resident — exactly backwards for a ledger whose job is to
// notice that spending. `Map` already iterates in insertion order, so this is three lines rather
// than a dependency.
//
// An evicted attempt starts from zero. That is the honest cost of a bounded map, and it is bounded
// by MAX_LEDGER_ATTEMPTS being far above the number of attempts that actually run at once.
export class AttemptLedger {
  private readonly budgets = new Map<string, CallBudget>()

  constructor(
    private readonly softPerHour: number,
    private readonly hardMultiple: number,
    private readonly maxAttempts: number = MAX_LEDGER_ATTEMPTS,
    private readonly now: () => number = Date.now,
  ) {}

  charge(attemptId: string): Charge {
    let budget = this.budgets.get(attemptId)
    if (budget === undefined) {
      // Floored at one: a cap of zero or below would read as "always full", but an empty map has no
      // oldest entry to evict, so the `set` below would still run and the map would grow without
      // bound, which is exactly what the cap exists to stop.
      if (this.budgets.size >= Math.max(1, this.maxAttempts)) {
        const oldest = this.budgets.keys().next()
        if (!oldest.done) this.budgets.delete(oldest.value)
      }
      budget = new CallBudget(this.softPerHour, this.hardMultiple, this.now)
      this.budgets.set(attemptId, budget)
    }
    return budget.charge()
  }

  // The verdict for the calls ALREADY recorded, without charging for the question. That is one call
  // behind what a new `charge()` would report: `charge()` records the call first and then judges, so
  // with `softPerHour = 1, hardMultiple = 2` and two charges made, this reads `over-soft` while a
  // third `charge()` reads `over-hard`. The gap is load-bearing for the gate in
  // `mcp-server.factory.ts`: the call that crosses a line is served and only arms the refusal for
  // the calls after it, so do not "fix" this to match `charge()`.
  //
  // The transport refuses a call before running it, and it cannot learn that by charging: a charge
  // to find out would count the very call being refused, so an attempt already over its ceiling
  // would climb further with every request it is denied.
  //
  // An attempt with no entry has spent nothing, which is `ok`. An attempt that was evicted reads the
  // same way, for the reason `charge` above documents — it starts again from zero.
  verdict(attemptId: string): Charge {
    return this.budgets.get(attemptId)?.peek() ?? 'ok'
  }

  // Exposed for the eviction test, for the same reason CallBudget exposes `inWindow`: a map that
  // only grows is a leak, and a leak with no assertion on it is one nobody notices.
  get size(): number {
    return this.budgets.size
  }
}
