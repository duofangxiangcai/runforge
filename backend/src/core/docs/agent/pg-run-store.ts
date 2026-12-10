import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { runIdempotentDdl } from '../../db/ddl'
import { unknownRun, type HeldAnswer, type RunRecord, type RunStorePort } from './run-store'
import type { DocAgentCallerKind } from './agent-shapes'
import type { DocVerdict } from './intent'
import type { PendingQuestion } from './pending-question'
import type { RamificationsReport } from './ramifications'

// The durable half of `RunStorePort`, beside `InMemoryRunStore` and behind the same token. It is
// the run half of what `pg-draft-store.ts` does for the draft: `UC-KNOW-10`'s identity has to
// survive between two calls, and a restart between them is exactly the case an in-process map
// cannot serve.
//
// **One column and one document.** The record is a jsonb value, because every field of `RunRecord`
// exists to be handed back whole to the call that resumes the run: the answer of `UC-DOCAG-3`
// continues THIS request, so everything the request carried and the agent has not consumed has to
// still be there. A column per field would make each later field a migration, and a reassembly that
// dropped one would resume a run that had quietly lost what the person said.
//
// **Every write is one statement, and it merges rather than replaces.** `record || $2::jsonb` is
// the `{ ...held, change }` the in-memory store writes, done inside the database: a read here and a
// write back would lose whatever another call wrote in between, and `resume` clearing a question
// while `holdReport` is landing is not a hypothetical, it is two front ends on one run. `resume`
// also has to REMOVE two keys, which is what `- 'question' - 'pending'` is: a key set to null would
// be a third state the readers of `question` do not have.
//
// **Every write touches the quiet clock**, which is why they share one path here as they do there:
// a write that forgot to touch it would leave a run that is being worked on looking abandoned to
// the sweep.

const RUN_DDL = `CREATE TABLE IF NOT EXISTS doc_agent_run (
  run    text PRIMARY KEY,
  record jsonb NOT NULL
)`

export class PostgresRunStore implements RunStorePort {
  private readonly nowMs: () => number
  private readonly newRunId: () => string

  // The clock is handed in, never read from the environment, and it is ONE clock: `createdAt` is
  // the same instant rendered for a person. Two clocks would let a record say it was created after
  // it was last touched.
  constructor(
    private readonly pool: Pool,
    opts: { now?: () => number; newRunId?: () => string } = {},
  ) {
    this.nowMs = opts.now ?? (() => Date.now())
    this.newRunId = opts.newRunId ?? randomUUID
  }

  async ensureTables(): Promise<void> {
    await runIdempotentDdl(this.pool, RUN_DDL)
  }

  async openRun(input: {
    caller: DocAgentCallerKind
    requestedBy: string
    openedBy: string
    wiki: string
    userPrompt: string
    verdict?: DocVerdict
    supplied?: string
  }): Promise<RunRecord> {
    const at = this.nowMs()
    const record: RunRecord = {
      run: this.newRunId(),
      caller: input.caller,
      requestedBy: input.requestedBy,
      openedBy: input.openedBy,
      wiki: input.wiki,
      userPrompt: input.userPrompt,
      // Omitted rather than stored as `undefined`, so a run whose user gave no verdict holds no key
      // at all: a present-but-undefined field is a third state neither `readIntent` nor
      // `routeRequest` has, and `JSON.stringify` would drop it anyway without saying so.
      ...(input.verdict === undefined ? {} : { verdict: input.verdict }),
      // The material the person handed over, held for the life of the pause. Same shape and same
      // reason: `routeRequest` reads the PRESENCE of this text as the switch between two lanes.
      ...(input.supplied === undefined ? {} : { supplied: input.supplied }),
      createdAt: new Date(at).toISOString(),
      touchedAtMs: at,
    }
    // A plain insert. A second run under one id is unreachable with `randomUUID`, and it is left to
    // the primary key rather than caught and renamed: the port has no refusal for it, so inventing
    // one here would make the two implementations answer differently, while a silent overwrite
    // would merge two requests into one identity and one draft pointer.
    await this.pool.query('INSERT INTO doc_agent_run (run, record) VALUES ($1, $2::jsonb)', [
      record.run,
      JSON.stringify(record),
    ])
    return record
  }

  async run(run: string): Promise<RunRecord | undefined> {
    const res = await this.pool.query('SELECT record FROM doc_agent_run WHERE run = $1', [run])
    return (res.rows[0] as { record: RunRecord } | undefined)?.record
  }

  // The question text is NOT a second argument, for the reason the in-memory store gives:
  // `PendingQuestion` already carries the text the user reads beside the candidates their answer is
  // checked against, and taking them apart would let a run hold a question whose words and whose
  // candidates came from two different renderings.
  async awaitAnswer(run: string, pending: PendingQuestion): Promise<RunRecord> {
    return this.merge(run, { question: pending.question, pending })
  }

  // The answer of the user resumes the run rather than starting one, which is the whole of
  // `UC-DOCAG-3`'s second scenario. What the answer SAYS is the caller's to route; this records the
  // system it named and that no question is open any more.
  async resume(run: string, system?: string): Promise<RunRecord> {
    return this.write(
      run,
      `UPDATE doc_agent_run
       SET record = (record - 'question' - 'pending') || $2::jsonb
       WHERE run = $1
       RETURNING record`,
      system === undefined ? {} : { system },
    )
  }

  async holdDraft(run: string, draft: { chain: string; id: string }): Promise<RunRecord> {
    return this.merge(run, { draft: { chain: draft.chain, id: draft.id } })
  }

  async holdReport(run: string, report: RamificationsReport): Promise<RunRecord> {
    return this.merge(run, { report })
  }

  // The answer this run gave, held for the call that takes up its offer. One jsonb key like the
  // report beside it, so a restart between the answer and the follow-up leaves the material of the
  // draft where the follow-up looks for it.
  async holdAnswer(run: string, answered: HeldAnswer): Promise<RunRecord> {
    return this.merge(run, { answered })
  }

  // Every run the store still holds, in no promised order: the sweep asks which of them have gone
  // quiet and reads the clock off each record, so an order here would be a promise nobody uses.
  async live(): Promise<RunRecord[]> {
    const res = await this.pool.query('SELECT record FROM doc_agent_run')
    return res.rows.map((row) => (row as { record: RunRecord }).record)
  }

  // Idempotent, and closing a run nobody opened is not refused, for the reason the in-memory
  // `close` gives: it only ever REMOVES, so an invented id is granted nothing by it, and a sweep
  // that cannot know whether it already ran must not be punished for asking twice.
  async close(run: string): Promise<void> {
    await this.pool.query('DELETE FROM doc_agent_run WHERE run = $1', [run])
  }

  private merge(run: string, change: Record<string, unknown>): Promise<RunRecord> {
    return this.write(
      run,
      'UPDATE doc_agent_run SET record = record || $2::jsonb WHERE run = $1 RETURNING record',
      change,
    )
  }

  // The one path every write goes through, so none of them can forget the quiet clock. The clock is
  // read HERE and merged with the change, rather than in each caller, for the same reason.
  private async write(
    run: string,
    sql: string,
    change: Record<string, unknown>,
  ): Promise<RunRecord> {
    const res = await this.pool.query(sql, [
      run,
      JSON.stringify({ ...change, touchedAtMs: this.nowMs() }),
    ])
    if (res.rowCount === 0) {
      throw unknownRun(run)
    }
    return (res.rows[0] as { record: RunRecord }).record
  }
}
