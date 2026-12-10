import { randomUUID } from 'node:crypto'
import { Inject, Injectable, Logger, type OnApplicationBootstrap, Optional } from '@nestjs/common'
import type { RunRecord } from './agent-shape'
import { AGENT_STATE, InMemoryAgentState, type AgentStatePort } from './agent-state.port'
import { assertTransition, isTerminal } from './run-state'

// The fields a transition may set: the status and the terminal fields written with it.
type RunTransition = Pick<RunRecord, 'status'> &
  Partial<Pick<RunRecord, 'summaryStatus' | 'resultRef' | 'outcomeReason' | 'finishedAt'>>

// The persisted runs store (DESIGN-0015 §Data model `run`) — durable run history that backs the live
// Home AI Agents list and feeds the REQ-0021 audit trace. The live state is in memory (callers poll it
// synchronously); every create/transition is written through `AgentStatePort` (Postgres `agent_run`)
// and the newest runs are read back at bootstrap. Memory is bounded: past `MAX_RUNS_IN_MEMORY` the
// oldest SETTLED runs drop out of memory (the database keeps them), so the list shows recent history.
// Status changes go through the run state machine, so an illegal transition
// is impossible even via the store.
//
// Records are immutable snapshots: every record the store hands out (`create`, `get`, `list`,
// `transition`) is frozen, and `transition` stores a new one. A record a caller holds therefore never
// changes under it and cannot be changed by it; read the run again (`get`) for its current state.
// The freeze is shallow: it guards the record's own fields, not the objects inside them.
export const MAX_RUNS_IN_MEMORY = 1000

@Injectable()
export class RunStore implements OnApplicationBootstrap {
  private readonly logger = new Logger(RunStore.name)
  private readonly runs = new Map<string, RunRecord>()
  private writes: Promise<void> = Promise.resolve()

  constructor(
    @Optional()
    @Inject(AGENT_STATE)
    private readonly state: AgentStatePort = new InMemoryAgentState(),
  ) {}

  // Read the history back. A run the previous process left `queued`/`running` has no worker any more
  // and is NOT resumed: it is marked `error` (interrupted) so nobody waits on it. A failing database
  // is logged, not fatal; the store then starts empty.
  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.state.ensureTables()
      const stored = await this.state.loadRuns(MAX_RUNS_IN_MEMORY)
      for (const run of stored) {
        this.runs.set(run.id, Object.freeze({ ...run }))
      }
      for (const run of stored) {
        if (!isTerminal(run.status)) {
          this.interrupt(run.id)
        }
      }
      await this.flush()
    } catch (err) {
      this.logger.error(`Could not load stored agent runs: ${String(err)}`)
    }
  }

  private interrupt(id: string): void {
    const run = this.runs.get(id) as RunRecord
    // queued → running → error, so the stored history still obeys the state machine.
    if (run.status === 'queued') this.transition(id, { status: 'running' })
    this.transition(id, {
      status: 'error',
      summaryStatus: 'Run interrupted',
      outcomeReason: 'interrupted: the backend restarted while this run was queued or running',
      finishedAt: new Date().toISOString(),
    })
  }

  // Resolves once every change so far has reached the port (tests, graceful shutdown).
  flush(): Promise<void> {
    return this.writes
  }

  private persist(run: RunRecord): void {
    // In call order, so a later state of a run cannot be overwritten by an earlier one.
    this.writes = this.writes
      .then(() => this.state.saveRun(run))
      .catch((err) => this.logger.error(`Could not persist run ${run.id}: ${String(err)}`))
  }

  private evict(): void {
    if (this.runs.size <= MAX_RUNS_IN_MEMORY) return
    const settled = [...this.runs.values()]
      .filter((r) => isTerminal(r.status))
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
    for (const r of settled.slice(0, this.runs.size - MAX_RUNS_IN_MEMORY)) {
      this.runs.delete(r.id)
    }
  }

  create(record: Omit<RunRecord, 'id'>): RunRecord {
    const id = `run-${randomUUID()}`
    const full: RunRecord = Object.freeze({ ...record, id })
    this.runs.set(id, full)
    this.persist(full)
    this.evict()
    return full
  }

  get(id: string): RunRecord | undefined {
    return this.runs.get(id)
  }

  // Newest first — the Home list shows recent runs at the top.
  list(): RunRecord[] {
    return [...this.runs.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt))
  }

  // Move a run to a new status (guarded by the state machine) and patch terminal fields. Identity,
  // ownership and ordering fields (`id`, `startedBy`, `startedAt`, ...) are fixed at create.
  transition(id: string, patch: RunTransition): RunRecord {
    const run = this.runs.get(id)
    if (!run) {
      throw new Error(`Unknown run: ${id}`)
    }
    assertTransition(run.status, patch.status)
    const next: RunRecord = Object.freeze({ ...run, ...patch })
    this.runs.set(id, next)
    this.persist(next)
    return next
  }

  // Ids are random, never reused: an in-flight job or a trace entry that still holds an old id cannot
  // resolve to a different run created after the clear, nor to a stored one if boot loading failed.
  clear(): void {
    this.runs.clear()
  }
}
