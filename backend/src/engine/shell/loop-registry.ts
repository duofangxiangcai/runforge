import { Injectable } from '@nestjs/common'
import { performance } from 'node:perf_hooks'

// Loop watchdog registry (HLT §4.3). Every loop owner calls `registerLoop` once at startup and `tick`
// once per iteration. Memory only, monotonic time. HLT reads `snapshot()` every 10 s to raise
// `loop-stalled` and fail `/livez`; this registry itself decides nothing.

export interface LoopState {
  name: string
  intervalS: number
  liveness: boolean // false for the reviewer-lane pool, CIO, SAT: a stall alerts but never fails /livez
  lastTickMs: number // performance.now() of the last tick (registration counts as one)
  lateBy: number // ms past lateFactor × interval; 0 when on time
}

export const LATE_FACTOR = 3

@Injectable()
export class LoopRegistry {
  private readonly loops = new Map<string, { intervalS: number; liveness: boolean; last: number }>()

  constructor(private readonly now: () => number = () => performance.now()) {}

  registerLoop(name: string, intervalS: number, liveness: boolean): void {
    if (!(intervalS > 0)) throw new Error(`loop "${name}": intervalS must be > 0`)
    this.loops.set(name, { intervalS, liveness, last: this.now() })
  }

  tick(name: string): void {
    const loop = this.loops.get(name)
    if (!loop) throw new Error(`loop "${name}" ticked before registerLoop`)
    loop.last = this.now()
  }

  unregister(name: string): void {
    this.loops.delete(name)
  }

  snapshot(): LoopState[] {
    const t = this.now()
    return [...this.loops].map(([name, l]) => ({
      name,
      intervalS: l.intervalS,
      liveness: l.liveness,
      lastTickMs: l.last,
      lateBy: Math.max(0, t - l.last - LATE_FACTOR * l.intervalS * 1000),
    }))
  }
}
