// HLT selfcheck. Run from backend/ with required env/DB: set -a && . ./.env && set +a &&
//   npx ts-node --transpile-only src/edges/hlt/hlt.selfcheck.ts
// Writes rows under subjects 'sc-<random>' and removes them again at the end.
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { applySchemas, LoopRegistry } from '../../engine/shell'
import { ALERT_CAUSES } from './alert-causes'
import { type DirectSender, HltService } from './hlt.service'
import { installUnhandledRejectionLogger } from '../../core/logging/unhandled-rejection'
import './hlt.schema'

async function main(): Promise<void> {
  // a throwaway schema, dropped at the end: nothing is left in the app schema
  const schema = `sc_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const pool = new Pool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    options: `-c search_path=${schema}`,
  })
  await pool.query(`create schema if not exists "${schema}"`)
  await applySchemas(pool, ['hlt'])
  const tag = `sc-${randomUUID().slice(0, 8)}`
  const startedAt = (await pool.query<{ t: Date }>('select now() as t')).rows[0].t
  let clock = 0
  const loops = new LoopRegistry(() => clock)
  const sent: Array<{ subject: string; text: string }> = []
  const sender: DirectSender = { deliver: async (m) => (sent.push(m), 'delivered') }
  let dbUp = true
  const hlt = new HltService(pool, loops, sender, { outageAlertAfterMin: 0 }, async () => {
    if (!dbUp) throw new Error('db down (simulated)')
  })
  const count = async (sql: string, p: unknown[]) =>
    (await pool.query<{ n: number }>(sql, p)).rows[0].n
  try {
    await hlt.start(false)
    // inv 6: every cause has a routing row and a runbook.
    for (const [c, row] of Object.entries(ALERT_CAUSES)) assert.ok(row.audience && row.runbook, c)
    assert.equal(
      await count(`select count(*)::int as n from alert_cause`, []),
      Object.keys(ALERT_CAUSES).length,
    )

    // inv 1-2: 100 raises of one (subject, cause) -> one row, one notification; another cause -> a second.
    for (let i = 0; i < 100; i++) await hlt.raise(`${tag}-a`, 'read-failed', { i })
    await hlt.raise(`${tag}-a`, 'credential-rejected', {})
    assert.equal(
      await count(`select count(*)::int as n from health_alert where subject = $1`, [`${tag}-a`]),
      2,
    )
    assert.equal(
      await count(
        `select count(*)::int as n from hlt_notification_pending where subject = $1 and cause = 'read-failed'`,
        [`${tag}-a`],
      ),
      1,
    )
    assert.deepEqual(await hlt.recover(`${tag}-a`, 'read-failed'), { closed: true })
    assert.deepEqual(await hlt.recover(`${tag}-a`, 'read-failed'), { closed: false })
    const pending = await pool.query<{ id: string; kind: string }>(
      `select id, kind from hlt_notification_pending where subject = $1 and cause = 'read-failed' order by kind`,
      [`${tag}-a`],
    )
    assert.deepEqual(
      pending.rows.map((r) => r.kind),
      ['close', 'open'],
    )
    await hlt.markNotified(pending.rows[0].id, 'delivered')
    assert.equal(
      await count(`select count(*)::int as n from hlt_notification_pending where id = $1`, [
        pending.rows[0].id,
      ]),
      0,
    )

    // inv 3: a window closed before the threshold gives no alert; overlaps answers on DB time.
    await hlt.openOutage(`${tag}-gl`)
    assert.ok(hlt.inOutage(`${tag}-gl`))
    await hlt.closeOutage(`${tag}-gl`)
    assert.equal(
      await count(`select count(*)::int as n from health_alert where subject = $1`, [`${tag}-gl`]),
      0,
    )
    const ov = await hlt.overlaps(
      `${tag}-gl`,
      new Date(Date.now() - 60_000).toISOString(),
      new Date(Date.now() + 60_000).toISOString(),
    )
    assert.ok(ov.overlapped)
    // FIX-CORE 8j: a close the DB refuses keeps the window open in memory; the watchdog retries it.
    await hlt.openOutage(`${tag}-cf`)
    const realQuery = pool.query.bind(pool)
    ;(pool as unknown as { query: unknown }).query = async (sql: unknown, p?: unknown) =>
      String(sql).includes('update outage_window set closed_at')
        ? Promise.reject(new Error('db refused (simulated)'))
        : realQuery(sql as string, p as unknown[])
    await hlt.closeOutage(`${tag}-cf`)
    ;(pool as unknown as { query: unknown }).query = realQuery
    assert.ok(hlt.inOutage(`${tag}-cf`), 'FIX-CORE 8j: memory window kept when the close failed')
    await hlt.watchdogTick()
    assert.ok(!hlt.inOutage(`${tag}-cf`), 'FIX-CORE 8j: closed on retry')
    assert.equal(
      await count(
        `select count(*)::int as n from outage_window where subject = $1 and closed_at is null`,
        [`${tag}-cf`],
      ),
      0,
    )
    // FIX-CORE 5: start()'s first backup probe / metrics job never reject unhandled
    {
      const unhandled: unknown[] = []
      const on = (e: unknown) => unhandled.push(e)
      process.on('unhandledRejection', on)
      const h2 = new HltService(pool, loops, sender, {}, async () => undefined)
      ;(h2 as unknown as { backupProbe: () => Promise<void> }).backupProbe = async () => {
        throw new Error('probe boom')
      }
      ;(h2 as unknown as { metricsJob: () => Promise<void> }).metricsJob = async () => {
        throw new Error('metrics boom')
      }
      await h2.start(true)
      await new Promise((r) => setTimeout(r, 200))
      h2.stop()
      process.off('unhandledRejection', on)
      assert.equal(unhandled.length, 0, 'FIX-CORE 5: no unhandled rejection from HLT start')
    }
    // FIX-CORE 5: the process-wide net logs an unhandled rejection instead of exiting
    {
      const logged: string[] = []
      const off = installUnhandledRejectionLogger({ error: (m: string) => void logged.push(m) })
      void Promise.reject(new Error('slipped through'))
      await new Promise((r) => setTimeout(r, 50))
      off()
      assert.ok(
        logged.some((m) => m.includes('slipped through')),
        'FIX-CORE 5: rejection logged, process alive',
      )
    }
    // An old open window alerts once on the watchdog tick; closing it gives one recovery notification.
    await hlt.openOutage(`${tag}-gw`, new Date(Date.now() - 11 * 60_000).toISOString())
    await hlt.watchdogTick()
    await hlt.watchdogTick()
    await hlt.closeOutage(`${tag}-gw`)
    assert.equal(
      await count(
        `select count(*)::int as n from alert_notification n join health_alert a on a.id = n.alert_id
          where a.subject = $1 and a.cause = 'outage'`,
        [`${tag}-gw`],
      ),
      2,
    )

    // Watchdog: a stalled liveness loop fails /livez; a stalled reviewer pool only alerts.
    loops.registerLoop(`${tag}.live`, 1, true)
    loops.registerLoop(`${tag}.lanes`, 1, false)
    clock += 10_000
    assert.deepEqual(hlt.livez(), { ok: false, late: [`${tag}.live`] })
    await hlt.watchdogTick()
    assert.equal(
      await count(
        `select count(*)::int as n from health_alert where subject like $1 and cause = 'loop-stalled' and recovered_at is null`,
        [`loop:${tag}.%`],
      ),
      2,
    )
    loops.tick(`${tag}.live`)
    loops.tick(`${tag}.lanes`)
    await hlt.watchdogTick()
    assert.equal(
      await count(
        `select count(*)::int as n from health_alert where subject like $1 and recovered_at is null`,
        [`loop:${tag}.%`],
      ),
      0,
    )
    assert.equal(hlt.livez().ok, true)

    // readyz waits for every part.
    assert.deepEqual(hlt.readyz().missing, ['takeover-scan', 'wfr-loaded'])
    hlt.setReady('takeover-scan')
    hlt.setReady('wfr-loaded')
    assert.equal(hlt.readyz().ok, true)

    // DB outage path (inv 5, §4.4): 3 failed probes open the memory window, loops stay live, alerts buffer,
    // the direct sender fires at the threshold, recovery writes the window and the buffered alert.
    dbUp = false
    for (let i = 0; i < 3; i++) await hlt.probeDb()
    assert.ok(hlt.inOutage('database'))
    assert.equal(hlt.readyz().ok, false)
    clock += 10_000
    assert.equal(hlt.livez().ok, true)
    await hlt.raise(`${tag}-b`, 'read-failed', {})
    assert.equal(
      await count(`select count(*)::int as n from health_alert where subject = $1`, [`${tag}-b`]),
      0,
    )
    await hlt.probeDb()
    assert.ok(sent.some((m) => m.subject.includes(`${tag}-b`)))
    assert.ok(sent.some((m) => m.subject.includes('outage: database')))
    dbUp = true
    await hlt.probeDb()
    assert.ok(!hlt.inOutage('database'))
    const b = await pool.query<{ buffered: boolean; state: string }>(
      `select a.buffered, n.state from health_alert a join alert_notification n on n.alert_id = a.id where a.subject = $1`,
      [`${tag}-b`],
    )
    assert.deepEqual(b.rows, [{ buffered: true, state: 'direct' }])
    assert.equal(
      await count(
        `select count(*)::int as n from outage_window where subject = 'database' and source = 'db-probe' and opened_at >= $1 and closed_at is not null`,
        [startedAt],
      ),
      1,
    )
    assert.ok(sent.some((m) => m.text.startsWith('recovered: database')))

    // Disk hysteresis: >= 85 % opens, < 75 % recovers.
    hlt.reportDisk({ ssdUsedPct: 90, artifactUsedPct: 10 })
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(
      await count(
        `select count(*)::int as n from hlt_open_alerts where subject = 'ssd' and cause = 'disk-high'`,
        [],
      ),
      1,
    )
    hlt.reportDisk({ ssdUsedPct: 80, artifactUsedPct: 10 })
    hlt.reportDisk({ ssdUsedPct: 50, artifactUsedPct: 10 })
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(
      await count(
        `select count(*)::int as n from hlt_open_alerts where subject = 'ssd' and cause = 'disk-high'`,
        [],
      ),
      0,
    )

    await hlt.metricsJob()
    assert.match(hlt.metrics(), /wb_health_alerts_open/)
    console.log('HLT selfcheck OK')
  } finally {
    hlt.stop()
    await pool.query(
      `delete from health_alert where subject like $1 or subject like $2 or (subject = 'ssd' and since >= $3)`,
      [`${tag}%`, `loop:${tag}%`, startedAt],
    )
    await pool.query(`delete from health_alert where subject = 'database' and since >= $1`, [
      startedAt,
    ])
    await pool.query(
      `delete from outage_window where subject like $1 or (subject = 'database' and opened_at >= $2)`,
      [`${tag}%`, startedAt],
    )
    await pool.query(`delete from loop_tick where loop like $1`, [`${tag}%`])
    await pool.query(`drop schema if exists "${schema}" cascade`).catch(() => undefined)
    await pool.end()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
