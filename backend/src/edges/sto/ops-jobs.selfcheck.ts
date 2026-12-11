// P6-OPS-JOBS selfcheck: retention registry invariants, ticket erasure leaves nothing, reclaim order, backup record,
// component metrics, runbook + correlation lint. Run from backend/ with required env/DB:
//   cd backend && set -a && . ./.env && set +a && npx ts-node --transpile-only src/edges/sto/ops-jobs.selfcheck.ts
// Runs in a throwaway schema (sc_ops_<random>) of the dev database named in .env, dropped at the end: the shared
// `app` schema is never touched. Scratch dirs live under tmp.
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import { applySchemas } from '../../engine/shell'
import '../../engine/eng/eng.schema'
import '../../engine/hac/hac.schema'
import '../../engine/swp/swp.schema'
import '../../engine/la/la.schema'
import '../../engine/wfr/wfr.schema'
import '../../runtime/mgw/mgw.schema'
import '../../runtime/cap/cap.schema'
import '../../runtime/agt/agt.schema'
import '../../runner/rnr/server/rnr.schema'
import '../../visit/vex/vex.schema'
import '../../visit/jdg/jdg.schema'
import '../../visit/ph/ph.schema'
import '../ext/ports/ext-ports.schema'
import '../ext/drain/drain.schema'
import '../hlt/hlt.schema'
import '../sat/sat.schema'
import '../cio/cio.schema'
import { RECORD_KINDS } from '../../engine/hac/hac.types'
import { renderSeries } from '../hlt/component-metrics.module'
import { correlationViolations } from '../../lint/correlation-id'
import { runbookViolations } from '../../lint/runbook-exists'
import { ArtifactStore } from './artifact.store'
import { BackupService } from './backup.service'
import { parseEnvNumber } from '../../core/util/env-number'
import { markLostArtifacts } from './lost-scan'
import { Retention } from './retention'
import './retention-registry'
import './sto.schema'

// Tables that carry run_id / ticket_* without their own retention_target row, and why.
const EXEMPT: Record<string, string> = {
  sweep_slot: 'on delete cascade from run; intake slots have no Run',
  ai_call:
    'legacy a-class model ledger: its own 90-day retention (core/ai-provider/ledger.ts); ids only, no content',
  audit:
    'legacy a-class governance audit: durable by design (core/audit); ids only, no ticket content',
}

async function main(): Promise<void> {
  const schema = `sc_ops_${randomUUID().slice(0, 8)}`
  const pool = new Pool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    options: `-c search_path=${schema}`,
  })
  await pool.query(`create schema if not exists "${schema}"`)
  await applySchemas(pool)
  const root = await mkdtemp(join(tmpdir(), 'ops-selfcheck-'))
  const store = new ArtifactStore(pool, root)
  const alerts: string[] = []
  const retention = new Retention(
    pool,
    store,
    {
      raise: async (s, c) => (alerts.push(`${s}:${c}`), { alertId: '', opened: true }),
      recover: async () => ({ closed: false }),
      reportDisk: () => undefined,
    },
    { ssdPath: root },
  )
  const q = async <T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    p: unknown[] = [],
  ) => (await pool.query<T>(sql, p)).rows
  const count = async (table: string, where: string, p: unknown[]) =>
    Number((await q<{ n: string }>(`select count(*) n from "${table}" where ${where}`, p))[0].n)
  const wf = `sc-wf-${randomUUID().slice(0, 8)}`
  const tickets: string[] = []
  const runIds: string[] = []
  try {
    // ---- 1. registry invariants (STO inv 7 / FF-25) ----
    const policies = await q<{ data_class: string; n: string }>(
      `select p.data_class, count(t.*) n from retention_policy p left join retention_target t using (data_class) group by 1`,
    )
    for (const p of policies) {
      if (p.data_class === 'backups') continue // dumps: file-time, pruned by BackupService
      assert.ok(Number(p.n) >= 1, `data class ${p.data_class} has no retention_target`)
    }
    const registered = new Set(
      (await q<{ t: string }>(`select schema_table t from retention_target`)).map((r) => r.t),
    )
    const carriers = await q<{ t: string; c: string }>(
      `select c.table_name t, c.column_name c from information_schema.columns c
         join information_schema.tables x on x.table_schema = c.table_schema and x.table_name = c.table_name and x.table_type = 'BASE TABLE'
        where c.table_schema = $1 and c.column_name in ('run_id','ticket_ref','ticket_id','lead_run_id')`,
      [schema],
    )
    const uncovered = carriers
      .filter((r) => !registered.has(r.t) && !EXEMPT[r.t])
      .map((r) => `${r.t}.${r.c}`)
    assert.deepEqual(
      uncovered,
      [],
      `tables holding run/ticket ids without a retention_target: ${uncovered.join(', ')}`,
    )
    // Every foreign key into run / outbox / effect_execution / attempt / workflow_*: the child is registered or cascades.
    const fks = await q<{ child: string; parent: string; del: string }>(
      `select c.relname child, p.relname parent, k.confdeltype del from pg_constraint k
         join pg_class c on c.oid = k.conrelid join pg_class p on p.oid = k.confrelid
         join pg_namespace n on n.oid = c.relnamespace
        where k.contype = 'f' and n.nspname = $1 and p.relname in ('run','outbox','effect_execution','attempt','plan','workflow_source')`,
      [schema],
    )
    const blockers = fks
      .filter((f) => f.del !== 'c' && !registered.has(f.child) && !EXEMPT[f.child])
      .map((f) => `${f.child}->${f.parent}`)
    assert.deepEqual(blockers, [], `foreign keys that would block reclaim: ${blockers.join(', ')}`)

    // ---- fixtures ----
    const [src] = await q<{ id: string }>(
      `insert into workflow_source (name, origin, body, body_hash, submitted_by, schema_version) values ($1,'admin','x',$1,'sc',1) returning id`,
      [wf],
    )
    await q(
      `insert into workflow_version (name, version, source_id, state, resolved, schema_version, content_hash, plugin_fingerprints, agent_versions)
       values ($1, 1, $2, 'active', '{}', 1, $1, '{}', '{}')`,
      [wf, src.id],
    )
    const mkRun = async (ticket: string, state: 'done' | 'active', endedDaysAgo: number | null) => {
      const id = randomUUID()
      await q(
        `insert into run (id, ticket_ref, ticket_synthetic, repo, workflow_name, workflow_version, station, entry_key, visit_seq, state,
                          visit_stage, version, created_by, schema_version, terminal_kind, ended_at)
         values ($1,$2,false,'r',$3,1,'s','e1',1,$4,'working',1,'sc',1,$5, case when $6::int is null then null else now() - make_interval(days => $6::int) end)`,
        [id, ticket, wf, state, state === 'done' ? 'success' : null, endedDaysAgo],
      )
      runIds.push(id)
      return id
    }
    const mkChildren = async (runId: string, ticket: string, ageDays: number) => {
      await q(
        `insert into run_history (run_id, seq, kind, schema_version, at) values ($1,1,'enter',1, now() - make_interval(days => $2))`,
        [runId, ageDays],
      )
      await q(
        `insert into action_record (person_user_id, person_account_roles, action, kind, applied, run_id, reason, schema_version, at)
         values ('u','{}','a',$3,true,$1,'r',1, now() - make_interval(days => $2))`,
        [runId, ageDays, RECORD_KINDS[0]],
      )
      const [ob] = await q<{ id: string }>(
        `insert into outbox (consumer, kind, subject_kind, subject_id, run_id, entry_key, effect_name, payload, on_fail, schema_version, created_at)
         values ('ext','effect','run',$1,$1,'e1',$2,'{}','{}',1, now() - make_interval(days => $3)) returning id`,
        [runId, `fx-${randomUUID()}`, ageDays],
      )
      await q(
        `insert into effect_execution (id, idem_key, bound, kind, subject_kind, subject_id, entry_key, effect_name, breaker_subject, state, finished_at, schema_version)
         values ($1,$2,'none','effect','run',$3,'e1','fx','gitlab-write','done', now() - make_interval(days => $4), 1)`,
        [ob.id, `k-${randomUUID()}`, runId, ageDays],
      )
      await q(
        `insert into effect_outcome (execution_id, kind, try, created_at) values ($1,'applied',1, now() - make_interval(days => $2))`,
        [ob.id, ageDays],
      )
      await q(
        `insert into usage_log (purpose, agent_id, agent_version, outcome, correlation_id, ticket_id, run_id)
         values ('p','a','1','ok','c',$1,$2)`,
        [ticket, runId],
      )
    }

    // ---- 2. erase: nothing left, idempotent, refuses an open Run ----
    const t1 = `SC-${randomUUID()}`
    tickets.push(t1)
    const r1 = await mkRun(t1, 'done', 1)
    await mkChildren(r1, t1, 1)
    await q(
      `insert into pseudonym_map (ticket_id, kind, n, pseudonym, original_digest, original_enc, expires_at) values ($1,'email',1,'EMAIL_1','\\x01','\\x02', now() + interval '1 day')`,
      [t1],
    )
    await q(
      `insert into ledger_entry (ledger, owner_station, key, version, state, payload, schema_version, written_by_station, ticket_ref) values ('sc','s',$1,1,'open','{}',1,'s',$1)`,
      [t1],
    )
    await q(
      `insert into pending_item (station, from_kind, findings, actions, state, version, ticket_ref) values ('s','x','[]','[]','open',1,$1)`,
      [t1],
    )
    const put = await store.put({
      attemptId: `sc-${randomUUID().slice(0, 8)}`,
      phase: 'p',
      name: 'a.md',
      class: 'deliverable',
      runId: r1,
      ticketRef: t1,
      body: Buffer.from('x'),
    })
    assert.equal(put.kind, 'stored')
    const file = put.kind === 'stored' ? join(root, put.ref.path) : ''
    assert.ok(existsSync(file))
    const open = `SC-${randomUUID()}`
    tickets.push(open)
    await mkRun(open, 'active', null)
    await assert.rejects(retention.erase(open, 'sc'), /open Run/)

    const er = await retention.erase(t1, 'sc')
    console.log('erase result', JSON.stringify(er))
    assert.deepEqual(er.remaining, {}, 'rows left after erase')
    assert.ok(er.completeAfter, 'erasure not marked complete')
    assert.ok(!existsSync(file), 'artifact file survived erase')
    assert.equal(await count('run', 'ticket_ref = $1', [t1]), 0)
    for (const [tbl, col] of [
      ['run_history', 'run_id'],
      ['action_record', 'run_id'],
      ['outbox', 'run_id'],
      ['effect_execution', 'subject_id'],
    ] as const) {
      assert.equal(await count(tbl, `${col} = $1`, [r1]), 0, tbl)
    }
    assert.equal(
      await count('effect_outcome', `execution_id in (select id from outbox where run_id = $1)`, [
        r1,
      ]),
      0,
    )
    assert.equal(await count('pseudonym_map', 'ticket_id = $1', [t1]), 0)
    assert.equal(await count('ledger_entry', 'ticket_ref = $1', [t1]), 0)
    assert.equal(await count('pending_item', 'ticket_ref = $1', [t1]), 0)
    assert.equal(await count('usage_log', 'ticket_id = $1', [t1]), 0)
    assert.equal(
      await count('usage_log', `run_id = $1 and ticket_id like 'erased:%'`, [r1]),
      1,
      'usage_log keeps the cost row, ticket id pseudonymised',
    )
    assert.equal(await count('artifact', 'ticket_ref = $1', [t1]), 0)
    const again = await retention.erase(t1, 'sc')
    assert.equal(again.id, er.id, 'one erasure record per ticket')
    assert.deepEqual(again.classes, {}, 'second erase finds nothing')
    const rec = JSON.stringify(
      await q(`select * from erasure_record where ticket_hash = $1`, [er.ticketHash]),
    )
    assert.ok(!rec.includes(t1), 'erasure record must not hold the ticket')

    // ---- 3. reclaim: old Run goes with all its children (children first, Run last), young and active Runs stay ----
    const tOld = `SC-${randomUUID()}`,
      tYoung = `SC-${randomUUID()}`
    tickets.push(tOld, tYoung)
    const rOld = await mkRun(tOld, 'done', 800)
    await mkChildren(rOld, tOld, 800)
    const rYoung = await mkRun(tYoung, 'done', 5)
    await mkChildren(rYoung, tYoung, 5)
    await q(
      `insert into pseudonym_map (ticket_id, kind, n, pseudonym, original_digest, original_enc, expires_at) values ($1,'email',1,'EMAIL_1','\\x01','\\x02', now() - interval '1 hour'), ($2,'email',1,'EMAIL_1','\\x01','\\x02', now() + interval '30 days')`,
      [tOld, tYoung],
    )
    let last = await retention.reclaimTick()
    for (
      let i = 0;
      i < 5 &&
      ((await count('run', 'id = $1', [rOld])) > 0 ||
        (await count('outbox', 'run_id = $1', [rOld])) > 0);
      i++
    )
      last = await retention.reclaimTick()
    assert.equal(
      await count('run', 'id = $1', [rOld]),
      0,
      `old Run not reclaimed: ${JSON.stringify(last.errors)}`,
    )
    for (const [tbl, col] of [
      ['run_history', 'run_id'],
      ['action_record', 'run_id'],
      ['outbox', 'run_id'],
    ] as const) {
      assert.equal(await count(tbl, `${col} = $1`, [rOld]), 0, `${tbl} orphaned after Run reclaim`)
      assert.equal(await count(tbl, `${col} = $1`, [rYoung]), 1, `${tbl} of a young Run must stay`)
    }
    assert.equal(await count('run', 'id = $1', [rYoung]), 1)
    assert.equal(
      await count('pseudonym_map', 'ticket_id = $1', [tOld]),
      0,
      'expired pseudonym row stays',
    )
    assert.equal(await count('pseudonym_map', 'ticket_id = $1', [tYoung]), 1)
    assert.ok(
      (await count('retention_run', 'finished_at is not null', [])) >= 1,
      'no retention_run record',
    )

    // ---- 4. backup record ----
    const dir = await mkdtemp(join(tmpdir(), 'backup-selfcheck-'))
    const backup = new BackupService(pool, { dir, keep: 2, tmpStaleMin: 1 })
    const dumps = ['20261101-020000', '20261102-020000', '20261103-020000']
    for (const d of dumps)
      await writeFile(
        join(dir, `workbench-${d}.dump`),
        Buffer.concat([Buffer.from('PGDMP'), Buffer.alloc(100)]),
      )
    await writeFile(join(dir, 'workbench-20261104-020000.dump'), 'not a dump')
    await writeFile(join(dir, 'workbench-20261105-020000.dump.tmp'), 'half')
    await utimes(
      join(dir, 'workbench-20261105-020000.dump.tmp'),
      new Date(Date.now() - 3600_000),
      new Date(Date.now() - 3600_000),
    )
    await mkdir(join(dir, 'drill'))
    await writeFile(
      join(dir, 'drill', '20261103-040000.json'),
      JSON.stringify({
        ok: true,
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        restoreSeconds: 7,
      }),
    )
    const scan = await backup.scan()
    assert.equal(scan.dumps, 4)
    assert.equal(scan.failed, 2, 'garbage dump and stale tmp are failed runs')
    assert.equal(scan.drills, 1)
    const runs = await q<{ path: string; state: string; restore_seconds: number | null }>(
      `select path, state, restore_seconds from backup_run where path like 'workbench-2026110%' or path like 'drill/20261103%'`,
    )
    assert.equal(runs.filter((r) => r.state === 'succeeded').length, 4) // 3 dumps + 1 drill
    assert.equal(runs.find((r) => r.path.startsWith('drill/'))?.restore_seconds, 7)
    assert.ok(
      (await readdir(dir)).filter((n) => n.endsWith('.manifest.jsonl')).length <= 2,
      'manifests pruned with their dumps',
    )
    assert.equal((await backup.scan()).dumps, 0, 'a recorded dump is not recorded twice')
    await q(
      `delete from backup_run where path like 'workbench-2026110%' or path like 'drill/20261103%'`,
    )
    // FIX-CORE 6: a bad STO_BACKUP_KEEP falls back to 14, and prune never deletes the last dump whatever `keep` is
    for (const bad of ['abc', '0', '-3', '1.5', 'NaN', ''])
      assert.equal(parseEnvNumber(bad, 14, { integer: true, min: 1 }), 14, `STO_BACKUP_KEEP=${bad}`)
    for (const keep of [Number.NaN, 0, -1]) {
      const nan = new BackupService(pool, { dir, keep, tmpStaleMin: 1 }) as unknown as {
        prune(names: string[]): Promise<number>
      }
      await nan.prune(await readdir(dir))
      assert.ok(
        (await readdir(dir)).filter((n) => /^workbench-\d{8}-\d{6}\.dump$/.test(n)).length >= 1,
        `keep=${keep} never deletes every backup`,
      )
    }
    await rm(dir, { recursive: true, force: true })

    // ---- 4b. G-STO-2: missing file -> lost + alert; present file untouched; recover when clean ----
    const lostTicket = `SC-${randomUUID()}`
    tickets.push(lostTicket)
    const rl = await mkRun(lostTicket, 'done', 1)
    const keep = await store.put({
      attemptId: `sc-${randomUUID().slice(0, 8)}`,
      phase: 'p',
      name: 'keep.md',
      class: 'deliverable',
      runId: rl,
      ticketRef: lostTicket,
      body: Buffer.from('k'),
    })
    const gone = await store.put({
      attemptId: `sc-${randomUUID().slice(0, 8)}`,
      phase: 'p',
      name: 'gone.md',
      class: 'deliverable',
      runId: rl,
      ticketRef: lostTicket,
      body: Buffer.from('g'),
    })
    assert.ok(keep.kind === 'stored' && gone.kind === 'stored')
    if (keep.kind === 'stored' && gone.kind === 'stored') {
      await rm(join(root, gone.ref.path))
      const hl: string[] = []
      const r = await markLostArtifacts(pool, root, {
        raise: async (s, c) => (hl.push(`raise:${s}:${c}`), { alertId: '', opened: true }),
        recover: async (s, c) => (hl.push(`recover:${s}:${c}`), { closed: true }),
      })
      assert.equal(r.lost, 1)
      assert.deepEqual(hl, ['raise:sto:artifact-lost'])
      assert.deepEqual(await store.get(gone.ref.id), { kind: 'absent', why: 'lost' })
      assert.equal(
        (await q<{ state: string }>(`select state from artifact where id = $1`, [keep.ref.id]))[0]
          .state,
        'stored',
      )
      const r2 = await markLostArtifacts(pool, root, {
        raise: async () => ({ alertId: '', opened: true }),
        recover: async (s, c) => (hl.push(`recover:${s}:${c}`), { closed: true }),
      })
      assert.equal(r2.lost, 0)
      assert.equal(hl[1], 'recover:sto:artifact-lost')
    }
    // FIX-CORE 8l: an overwrite lands at a new path and the row moves to it (old file removed), so row and bytes stay in
    //   step; the lost scan's sampled hash catches a file whose bytes no longer match its row
    {
      const att = `sc-${randomUUID().slice(0, 8)}`
      const v1 = await store.put({
        attemptId: att,
        phase: 'p',
        name: 'cp.bundle',
        class: 'checkpoint',
        runId: rl,
        ticketRef: lostTicket,
        body: Buffer.from('one'),
      })
      const v2 = await store.put({
        attemptId: att,
        phase: 'p',
        name: 'cp.bundle',
        class: 'checkpoint',
        runId: rl,
        ticketRef: lostTicket,
        body: Buffer.from('two'),
      })
      assert.ok(v1.kind === 'stored' && v2.kind === 'stored')
      if (v1.kind === 'stored' && v2.kind === 'stored') {
        assert.equal(v2.ref.id, v1.ref.id, 'same Artifact row')
        assert.notEqual(v2.ref.path, v1.ref.path, 'FIX-CORE 8l: overwrite at a new path')
        assert.equal(
          existsSync(join(root, v1.ref.path)),
          false,
          'old file removed after the row moved',
        )
        assert.equal(
          (
            await store.put({
              attemptId: att,
              phase: 'p',
              name: 'cp.bundle',
              class: 'checkpoint',
              runId: rl,
              ticketRef: lostTicket,
              body: Buffer.from('two'),
            })
          ).kind,
          'stored',
          'retried upload is found again',
        )
        await writeFile(join(root, v2.ref.path), 'torn') // bytes no longer match the row
        const r3 = await markLostArtifacts(
          pool,
          root,
          {
            raise: async () => ({ alertId: '', opened: true }),
            recover: async () => ({ closed: true }),
          },
          500,
          1,
        )
        assert.ok(r3.hashed >= 1)
        assert.equal(
          (await q<{ state: string }>(`select state from artifact where id = $1`, [v2.ref.id]))[0]
            .state,
          'lost',
          'FIX-CORE 8l: hash mismatch found by the scan',
        )
      }
    }

    // FIX-CORE 8m: an unreadable STO_SSD_PATH falls back to the artifact root, with one HealthAlert (not one per sample)
    {
      const raised: string[] = []
      const ret2 = new Retention(
        pool,
        store,
        {
          raise: async (sub, c) => (raised.push(`${sub}:${c}`), { alertId: '', opened: true }),
          recover: async () => ({ closed: true }),
          reportDisk: () => undefined,
        },
        { ssdPath: join(root, 'no-such-ssd-path') },
      )
      await ret2.sampleDisk()
      await ret2.sampleDisk()
      assert.deepEqual(raised, ['sto:ssd-path:read-failed'], 'FIX-CORE 8m: fallback alerted once')
    }

    // ---- 5. metrics + lints ----
    const m = await renderSeries(pool)
    assert.ok(
      m.text.includes('# TYPE swp_slots_due gauge') &&
        m.text.includes('# TYPE cap_shed_level gauge'),
      'component metrics missing',
    )
    console.log(`metrics skipped (table absent): ${m.skipped.join(', ') || 'none'}`)
    assert.deepEqual(runbookViolations(), [])
    const corr = correlationViolations()
    console.log(`correlation lint: ${corr.length} hit(s)`)
    corr.slice(0, 30).forEach((l) => console.log('  ' + l))
    assert.equal(corr.length, 0, 'run-scoped log calls without runId')
    console.log('ops-jobs selfcheck OK')
  } finally {
    for (const t of tickets) await retention.erase(t, 'sc-cleanup').catch(() => undefined)
    for (const id of runIds)
      await pool.query(`delete from run where id = $1`, [id]).catch(() => undefined)
    await pool.query(`delete from workflow_version where name = $1`, [wf]).catch(() => undefined)
    await pool.query(`delete from workflow_source where name = $1`, [wf]).catch(() => undefined)
    await rm(root, { recursive: true, force: true })
    await pool.query(`drop schema if exists "${schema}" cascade`)
    await pool.end()
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
