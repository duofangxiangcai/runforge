import type { Pool } from 'pg'
import { runIdempotentDdl } from '../core/db/ddl'
import type { BindingDefault, RunRecord } from './agent-shape'

// Injection token for the durable half of the agent feature's state.
export const AGENT_STATE = 'AGENT_STATE'

// What survives a restart: the admin's binding overrides and the run history. `BindingStore` and
// `RunStore` stay the synchronous owners of the live state (callers poll them in a loop) and write
// every change through this port; they read it back once at bootstrap.
export interface AgentStatePort {
  ensureTables(): Promise<void>
  loadBindings(): Promise<BindingDefault[]>
  saveBinding(binding: BindingDefault): Promise<void>
  // The newest `limit` runs, in any order.
  loadRuns(limit: number): Promise<RunRecord[]>
  // Upsert by `run.id`.
  saveRun(run: RunRecord): Promise<void>
}

// The test double and the no-database shape: keeps nothing a second store instance could read, but
// honours the port, so a spec can hand one to two stores in turn to model a restart.
export class InMemoryAgentState implements AgentStatePort {
  private readonly bindings = new Map<string, BindingDefault>()
  private readonly runs = new Map<string, RunRecord>()

  async ensureTables(): Promise<void> {
    // nothing to create: the state lives in the two maps below
  }

  async loadBindings(): Promise<BindingDefault[]> {
    return [...this.bindings.values()]
  }

  async saveBinding(binding: BindingDefault): Promise<void> {
    this.bindings.set(binding.capability, binding)
  }

  async loadRuns(limit: number): Promise<RunRecord[]> {
    return [...this.runs.values()]
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(0, limit)
  }

  async saveRun(run: RunRecord): Promise<void> {
    this.runs.set(run.id, run)
  }
}

// One jsonb document per row (the record is always handed back whole); `started_at` is the ISO text
// of the record, kept as a column only so "newest N" is an index range scan.
export class PgAgentState implements AgentStatePort {
  constructor(private readonly pool: Pool) {}

  async ensureTables(): Promise<void> {
    await runIdempotentDdl(
      this.pool,
      `create table if not exists agent_binding_default (
        capability text primary key,
        record     jsonb not null
      )`,
    )
    await runIdempotentDdl(
      this.pool,
      `create table if not exists agent_run (
        id         text primary key,
        started_at text not null,
        record     jsonb not null
      )`,
    )
    await runIdempotentDdl(
      this.pool,
      'create index if not exists agent_run_started_at on agent_run (started_at desc)',
    )
  }

  async loadBindings(): Promise<BindingDefault[]> {
    const { rows } = await this.pool.query<{ record: BindingDefault }>(
      'select record from agent_binding_default',
    )
    return rows.map((r) => r.record)
  }

  async saveBinding(binding: BindingDefault): Promise<void> {
    await this.pool.query(
      `insert into agent_binding_default (capability, record) values ($1, $2::jsonb)
       on conflict (capability) do update set record = excluded.record`,
      [binding.capability, JSON.stringify(binding)],
    )
  }

  async loadRuns(limit: number): Promise<RunRecord[]> {
    const { rows } = await this.pool.query<{ record: RunRecord }>(
      'select record from agent_run order by started_at desc limit $1',
      [limit],
    )
    return rows.map((r) => r.record)
  }

  async saveRun(run: RunRecord): Promise<void> {
    await this.pool.query(
      `insert into agent_run (id, started_at, record) values ($1, $2, $3::jsonb)
       on conflict (id) do update set record = excluded.record`,
      [run.id, run.startedAt, JSON.stringify(run)],
    )
  }
}
