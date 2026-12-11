import { notify, type Queryable } from '../shell'
import type { LoopAccounting } from '../la/loop-accounting'
import { SCHEMA_VERSION, type MoveSummary, type ReconcileOptions } from './eng.types'
import type { MovePlan, Step } from './move-plan'

// Applies a MovePlan in the fixed order of ENG §5.1 (D-02 final form). `trace` gets every step that
// wrote something, so FF-26 can check the order. Errors roll the caller's transaction back.

export class VersionConflict extends Error {}
export class DuplicateEventKey extends Error {}
export class HoldEvidenceUnwritable extends Error {}

const pgCode = (err: unknown): string | undefined => (err as { code?: string })?.code

export async function applyPlan(
  tx: Queryable,
  plan: MovePlan,
  la: LoopAccounting,
  opts: ReconcileOptions,
  trace: Step[],
  mode: { skipRun?: boolean } = {},
): Promise<{ outboxIds: number[]; actionRecordId: string | null }> {
  const r = plan.run
  // 1. CAS
  if (!mode.skipRun) {
    const { rowCount } = await tx.query(
      `update run set station = $3, entry_key = $4, visit_seq = $5, state = $6, visit_stage = $7, pending_effects = $8,
              hold_seq = $9, dispatch_gen = $10, dispatched_gen = $11, projection_due = $12, terminal_kind = $13,
              workflow_version = $14, interrupt_request = $15, entry_findings = $16, deferral_cause = $17,
              last_event_key = $18, version = version + 1
        where id = $1 and version = $2`,
      [
        r.id,
        plan.expectedVersion,
        r.station,
        r.entry_key,
        r.visit_seq,
        r.state,
        r.visit_stage,
        r.pending_effects,
        r.hold_seq,
        r.dispatch_gen,
        r.dispatched_gen,
        r.projection_due,
        r.terminal_kind,
        r.workflow_version,
        json(r.interrupt_request),
        json(r.entry_findings),
        json(r.deferral_cause),
        r.last_event_key,
      ],
    )
    if (!rowCount) throw new VersionConflict()
    trace.push('cas')
  }
  // 2. history
  if (plan.history && !mode.skipRun) {
    const h = plan.history
    try {
      await tx.query('savepoint eng_history')
      await tx.query(
        `insert into run_history (run_id, seq, event_key, kind, from_station, to_station, entry_key, entered_by_kind,
                                  entered_by, payload, schema_version)
         values ($1, (select coalesce(max(seq), 0) + 1 from run_history where run_id = $1), $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          r.id,
          h.eventKey,
          h.kind,
          h.from,
          h.to,
          h.entryKey,
          h.byKind,
          h.by,
          JSON.stringify(h.payload),
          SCHEMA_VERSION,
        ],
      )
      await tx.query('release savepoint eng_history')
    } catch (err) {
      if (pgCode(err) === '23505') throw new DuplicateEventKey()
      throw err
    }
    trace.push('history')
  }
  // 3. Hold: close first (one open Hold per Run), then insert with its evidence (K-190)
  if (plan.holdClose.length || plan.holdInsert) {
    for (const c of plan.holdClose) {
      await tx.query(
        `update hold set released_at = now(), released_by_kind = $2, released_by = $3 where id = $1 and released_at is null`,
        [c.holdId, c.byKind, c.byKind === 'superseded' ? (plan.holdInsert?.id ?? null) : c.by],
      )
    }
    const h = plan.holdInsert
    if (h) {
      try {
        await tx.query(
          `insert into hold (id, run_id, entry_key, reason, evidence, awaits, release_target, seq, event_key, schema_version)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            h.id,
            r.id,
            h.entryKey,
            h.reason,
            JSON.stringify(h.evidence),
            json(h.awaits),
            JSON.stringify(h.releaseTarget),
            h.seq,
            h.eventKey,
            SCHEMA_VERSION,
          ],
        )
      } catch (err) {
        if (['23514', '23502', '22P02'].includes(pgCode(err) ?? ''))
          throw new HoldEvidenceUnwritable((err as Error).message)
        throw err
      }
    }
    trace.push('hold')
  }
  // 4. LA: counts after the Hold row (K-289), Deadlines
  let notifyOk = true
  if (plan.la || plan.fire || plan.deadlines.length) {
    if (plan.la) {
      const p = await la.preview(tx, plan.la.charges, plan.la.resets, plan.la.ctx)
      await la.commit(tx, p)
    }
    for (const d of plan.deadlines) {
      if ('cancel' in d) await la.cancelDeadlines(tx, d.cancel)
      else await la.scheduleDeadline(tx, d.schedule)
    }
    if (plan.fire) {
      const f = await la.fire(tx, plan.fire)
      notifyOk = 'notify' in f && f.notify
    }
    trace.push('la')
  }
  // 5. internal Effects in the move (EI-8)
  if (plan.inTx.length) {
    for (const s of plan.inTx) await s.run(tx)
    trace.push('inTx')
  }
  // 6. decision record (HAC's closure)
  let actionRecordId: string | null = null
  if (opts.onDecision) {
    const summary: MoveSummary = {
      runId: r.id,
      kind: plan.history?.kind ?? 'move',
      eventKey: plan.history?.eventKey ?? null,
      fromStation: plan.history?.from ?? r.station,
      toStation: r.station,
      entryKey: r.entry_key,
      holdId: plan.holdInsert?.id ?? plan.holdClose[0]?.holdId,
      result: plan.result.kind,
    }
    actionRecordId = await opts.onDecision(tx, summary)
    const closedByPerson = plan.holdClose.filter((c) => c.byKind === 'person').map((c) => c.holdId)
    if (closedByPerson.length) {
      await tx.query(`update hold set release_record_id = $2 where id = any($1::uuid[])`, [
        closedByPerson,
        actionRecordId,
      ])
    }
    trace.push('decision')
  }
  // 7. outbox (immutable rows, ON CONFLICT (idem_key) DO NOTHING) + cancelled / resumed rows
  const ids: number[] = []
  const rows = plan.outbox.filter((o) => !o.onlyIfNotify || notifyOk)
  if (rows.length || plan.cancelled.length || plan.resumed.length || plan.deferral) {
    for (const o of rows) {
      const act = o.act ? { ...o.act, actionRecordId } : null
      const ins = await tx.query<{ id: string }>(
        `insert into outbox (consumer, kind, subject_kind, subject_id, run_id, entry_key, bound, effect_name, artifact_hash,
                             act, payload, on_fail, schema_version)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         on conflict (idem_key) do nothing returning id`,
        [
          o.consumer,
          o.kind,
          o.subjectKind,
          o.subjectId,
          r.id,
          o.entryKey,
          o.bound,
          o.effectName,
          o.artifactHash,
          json(act),
          JSON.stringify(o.payload),
          JSON.stringify(o.onFail),
          SCHEMA_VERSION,
        ],
      )
      if (ins.rows[0]) {
        ids.push(Number(ins.rows[0].id))
      } else {
        const ex = await tx.query<{ id: string }>(`select id from outbox where idem_key = $1`, [
          `${o.subjectKind}:${o.subjectId}|${o.entryKey}|${o.effectName}|${o.artifactHash}`,
        ])
        if (ex.rows[0]) ids.push(Number(ex.rows[0].id))
      }
    }
    for (const id of plan.cancelled) {
      await tx.query(
        `insert into outbox_cancelled (outbox_id) values ($1) on conflict do nothing`,
        [id],
      )
    }
    for (const id of plan.resumed) {
      await tx.query(`insert into outbox_resumed (outbox_id) values ($1)`, [id])
    }
    if (plan.deferral) {
      await tx.query(
        `insert into dispatch_deferral (run_id, entry_key, cause, gen, mode, reopen, extra) values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (run_id, entry_key) do update set cause = excluded.cause, last_seen = now(),
                                                       rounds = dispatch_deferral.rounds + 1, gen = excluded.gen,
                                                       mode = excluded.mode, reopen = excluded.reopen, extra = excluded.extra`,
        [
          r.id,
          plan.deferral.entryKey,
          JSON.stringify(plan.deferral.cause),
          plan.deferral.gen ?? null,
          plan.deferral.mode ?? null,
          json(plan.deferral.reopen),
          json(plan.deferral.extra),
        ],
      )
    }
    trace.push('outbox')
  }
  // NOTIFY is delivered on COMMIT, dropped on rollback.
  for (const id of ids) await notify(tx, 'outbox', String(id))
  for (const id of plan.resumed) await notify(tx, 'outbox', String(id))
  await notify(tx, 'sweep_wake', r.id)
  return { outboxIds: ids, actionRecordId }
}

const json = (v: unknown): string | null =>
  v === null || v === undefined ? null : JSON.stringify(v)
