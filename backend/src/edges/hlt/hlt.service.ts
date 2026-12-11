import { Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common'
import { performance } from 'node:perf_hooks'
import type { Pool } from 'pg'
import { errorMessage } from '../../core/util/error-message'
import type { LoopRegistry } from '../../engine/shell'
import { ALERT_CAUSES, type AlertCause, runbookUrl } from './alert-causes'

// HLT — health (HLT.md). Calls no component. Every method of the HealthApi half never throws to its
// caller: a failed alert write is buffered in memory and flushed once the database answers again.

export type ReadyPart = 'takeover-scan' | 'wfr-loaded' | 'db'

// The NotifyPort channel adapter HLT instantiates itself for the database-outage path (HLT §4.4,
// same contract as EXT §2.3). The concrete channel is an open environment item (G-HLT-1).
export const HLT_DIRECT_SENDER = Symbol('HLT_DIRECT_SENDER')
export interface DirectSender {
  deliver(msg: {
    dedupeKey: string
    audience: string
    subject: string
    text: string
  }): Promise<'delivered' | 'transient' | 'permanent'>
}

export interface HltOptions {
  outageAlertAfterMin: number
  dbProbeEveryS: number
  dbTimeoutS: number
  dbFailuresToOutage: number
  watchdogEveryS: number
  bufferMax: number
  directTimeoutS: number
  directTries: number
  readyParts: ReadyPart[]
  backupMaxAgeH: number
  drillMaxAgeDays: number
  backupProbeEveryMin: number
  metricsEveryS: number
  diskAlertPct: number
  diskRecoverPct: number
}

export const DEFAULT_HLT_OPTIONS: HltOptions = {
  outageAlertAfterMin: 10,
  dbProbeEveryS: 10,
  dbTimeoutS: 3,
  dbFailuresToOutage: 3,
  watchdogEveryS: 10,
  bufferMax: 200,
  directTimeoutS: 10,
  directTries: 3,
  readyParts: ['db', 'takeover-scan', 'wfr-loaded'],
  backupMaxAgeH: 26,
  drillMaxAgeDays: 35,
  // ponytail: hourly instead of a 07:00 schedule; raise/recover are idempotent upserts, so the
  // only difference is how soon a missing dump shows. Schedule it if the hour matters.
  backupProbeEveryMin: 60,
  metricsEveryS: 60,
  diskAlertPct: 85,
  diskRecoverPct: 75,
}

interface Buffered {
  subject: string
  cause: AlertCause
  evidence: Record<string, unknown>
  since: Date
  lastSeen: Date
  sentDirect: boolean
}

const HTTP_BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10]

export class HltService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('HLT')
  private readonly opts: HltOptions
  private readonly memOutages = new Map<string, Date>()
  private readonly pendingCloses = new Map<string, string>() // subject → requested close time, DB write failed
  private readonly ready = new Set<ReadyPart>()
  private readonly buffer = new Map<string, Buffered>()
  private bufferDropped = 0
  private readonly stalledRaised = new Set<string>()
  private readonly timers: NodeJS.Timeout[] = []
  private readonly bootMs = performance.now()
  private readyAfterS: number | null = null
  private dbFailures = 0
  private dbFirstFailAt: Date | null = null
  private dbOutageSince: Date | null = null
  private dbOutageSentDirect = false
  private disk: { ssdUsedPct: number; artifactUsedPct: number } | null = null
  private diskAlerts = { ssd: false, artifacts: false }
  private metricsText = ''
  // In-process metric sources of other components (ENG move counters …), appended to /api/metrics.
  private readonly metricSources = new Map<string, () => string>()
  private readonly http = new Map<string, { buckets: number[]; sum: number; count: number }>()
  private lastLoopFlush = 0

  constructor(
    private readonly pool: Pool,
    private readonly loops: LoopRegistry,
    private readonly sender: DirectSender | null,
    opts: Partial<HltOptions> = {},
    private readonly probe: () => Promise<unknown> = () => pool.query('select 1'),
  ) {
    this.opts = { ...DEFAULT_HLT_OPTIONS, ...opts }
  }

  // ------------------------------------------------------------------ lifecycle

  async onApplicationBootstrap(): Promise<void> {
    await this.start()
  }

  onModuleDestroy(): void {
    this.stop()
  }

  /** Boot: mirror the cause table, reload open windows, check the direct sender, start the jobs. */
  async start(timers = true): Promise<void> {
    try {
      for (const [cause, row] of Object.entries(ALERT_CAUSES)) {
        await this.pool.query(
          `insert into alert_cause (cause, audience, threshold, runbook_url) values ($1, $2, $3, $4)
           on conflict (cause) do update set audience = excluded.audience, threshold = excluded.threshold,
                                             runbook_url = excluded.runbook_url`,
          [cause, row.audience, row.threshold, `docs/runbooks/${row.runbook}`],
        )
      }
      await this.pool.query(`delete from alert_cause where not (cause = any($1))`, [
        Object.keys(ALERT_CAUSES),
      ])
      const { rows } = await this.pool.query<{ subject: string; opened_at: Date }>(
        `select subject, opened_at from outage_window where closed_at is null`,
      )
      for (const r of rows) this.memOutages.set(r.subject, r.opened_at)
      this.ready.add('db')
    } catch (err) {
      this.logger.error(`HLT boot read failed: ${errorMessage(err)}`)
    }
    if (this.sender) await this.recover('health', 'direct-sender-unconfigured')
    else
      await this.raise('health', 'direct-sender-unconfigured', {
        config: 'hlt.directSender.adapter',
      })
    if (!timers) return
    this.every(this.opts.dbProbeEveryS, () => this.probeDb())
    this.every(this.opts.watchdogEveryS, () => this.watchdogTick())
    this.every(this.opts.metricsEveryS, () => this.metricsJob())
    this.every(this.opts.backupProbeEveryMin * 60, () => this.backupProbe())
    this.backupProbe().catch((err) =>
      this.logger.error(`HLT backup probe failed: ${errorMessage(err)}`),
    )
    this.metricsJob().catch((err) =>
      this.logger.error(`HLT metrics job failed: ${errorMessage(err)}`),
    )
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t)
    this.timers.length = 0
  }

  private every(seconds: number, fn: () => Promise<void>): void {
    let running = false
    const t = setInterval(() => {
      if (running) return
      running = true
      fn()
        .catch((err) => this.logger.error(`HLT job failed: ${errorMessage(err)}`))
        .finally(() => (running = false))
    }, seconds * 1000)
    t.unref()
    this.timers.push(t)
  }

  // ------------------------------------------------------------------ HealthApi

  async raise(
    subject: string,
    cause: AlertCause,
    evidence: Record<string, unknown> = {},
  ): Promise<{ alertId: string; opened: boolean }> {
    if (this.inOutage('database')) return this.bufferAlert(subject, cause, evidence)
    try {
      const { rows } = await this.pool.query<{ id: string; opened: boolean }>(
        `with ins as (
           insert into health_alert (subject, cause, notify, runbook_url, evidence)
           values ($1, $2, $3, $4, $5)
           on conflict (subject, cause) where recovered_at is null
           do update set last_seen = now(), evidence = excluded.evidence
           returning id, (xmax = 0) as opened),
         n as (insert into alert_notification (alert_id, kind) select id, 'open' from ins where opened)
         select id, opened from ins`,
        [
          subject,
          cause,
          ALERT_CAUSES[cause].audience,
          runbookUrl(cause, subject),
          JSON.stringify(evidence),
        ],
      )
      return { alertId: rows[0].id, opened: rows[0].opened }
    } catch (err) {
      this.logger.error(`raise(${subject}, ${cause}) buffered: ${errorMessage(err)}`)
      return this.bufferAlert(subject, cause, evidence)
    }
  }

  async recover(subject: string, cause: AlertCause): Promise<{ closed: boolean }> {
    const key = `${subject}\u0000${cause}`
    const b = this.buffer.get(key)
    if (b) {
      this.buffer.delete(key)
      if (b.sentDirect)
        await this.sendDirect(b.subject, b.cause, `recovered: ${b.subject} ${b.cause}`, 'close')
      if (this.inOutage('database')) return { closed: true }
    }
    try {
      const { rows } = await this.pool.query<{ n: number }>(
        `with r as (update health_alert set recovered_at = now()
                     where subject = $1 and cause = $2 and recovered_at is null returning id),
              n as (insert into alert_notification (alert_id, kind) select id, 'close' from r)
         select count(*)::int as n from r`,
        [subject, cause],
      )
      return { closed: rows[0].n > 0 || b !== undefined }
    } catch (err) {
      this.logger.error(`recover(${subject}, ${cause}) failed: ${errorMessage(err)}`)
      return { closed: false }
    }
  }

  async openOutage(subject: string, at?: string): Promise<{ windowId: string }> {
    if (!this.memOutages.has(subject)) this.memOutages.set(subject, at ? new Date(at) : new Date())
    try {
      await this.pool.query(
        `insert into outage_window (subject, opened_at, source) values ($1, coalesce($2::timestamptz, now()), 'breaker')
         on conflict (subject) where closed_at is null do nothing`,
        [subject, at ?? null],
      )
      const { rows } = await this.pool.query<{ id: string }>(
        `select id from outage_window where subject = $1 and closed_at is null`,
        [subject],
      )
      return { windowId: rows[0]?.id ?? '' }
    } catch (err) {
      this.logger.error(`openOutage(${subject}) failed: ${errorMessage(err)}`)
      return { windowId: '' }
    }
  }

  async closeOutage(subject: string, at?: string): Promise<void> {
    try {
      await this.pool.query(
        `update outage_window set closed_at = coalesce($2::timestamptz, now())
          where subject = $1 and closed_at is null`,
        [subject, at ?? null],
      )
    } catch (err) {
      // The window stays open in memory (and in the DB) until the close is written; the watchdog retries it.
      this.pendingCloses.set(subject, at ?? new Date().toISOString())
      this.logger.error(`closeOutage(${subject}) failed, will retry: ${errorMessage(err)}`)
      return
    }
    this.pendingCloses.delete(subject)
    this.memOutages.delete(subject)
    // An alert exists only if the window was open >= outageAlertAfterMin; else this closes nothing.
    await this.recover(subject, 'outage')
  }

  /** W11: does [from, to] overlap an outage of `subject`? Both ends are DB time (inv 7). */
  async overlaps(
    subject: string,
    from: string,
    to: string,
  ): Promise<{ overlapped: boolean; windowIds: string[] }> {
    const windowIds: string[] = []
    if (
      subject === 'database' &&
      this.dbOutageSince &&
      this.dbOutageSince.getTime() <= Date.parse(to)
    ) {
      windowIds.push('database:memory')
    }
    try {
      const { rows } = await this.pool.query<{ id: string }>(
        `select id from outage_window
          where subject = $1
            and tstzrange(opened_at, coalesce(closed_at, now()), '[]') && tstzrange($2::timestamptz, $3::timestamptz, '[]')`,
        [subject, from, to],
      )
      windowIds.push(...rows.map((r) => r.id))
    } catch (err) {
      this.logger.error(`overlaps(${subject}) failed: ${errorMessage(err)}`)
    }
    return { overlapped: windowIds.length > 0, windowIds }
  }

  inOutage(subject: string): boolean {
    return this.memOutages.has(subject)
  }

  tick(loop: string): void {
    this.loops.tick(loop)
  }

  registerLoop(loop: string, intervalS: number, liveness: boolean): void {
    this.loops.registerLoop(loop, intervalS, liveness)
  }

  setReady(part: ReadyPart): void {
    this.ready.add(part)
    if (this.readyAfterS === null && this.isReady()) {
      this.readyAfterS = (performance.now() - this.bootMs) / 1000
      void this.evalObjective('crash-ready', this.readyAfterS, this.readyAfterS <= 120)
    }
  }

  /** STO's disk sample (loop sto.disk). 85 % opens, below 75 % recovers (hysteresis). */
  reportDisk(sample: { ssdUsedPct: number; artifactUsedPct: number }): void {
    this.disk = sample
    const step = (which: 'ssd' | 'artifacts', pct: number, cause: AlertCause) => {
      if (pct >= this.opts.diskAlertPct && !this.diskAlerts[which]) {
        this.diskAlerts[which] = true
        void this.raise(which, cause, { usedPct: pct })
      } else if (pct < this.opts.diskRecoverPct && this.diskAlerts[which]) {
        this.diskAlerts[which] = false
        void this.recover(which, cause)
      }
    }
    step('ssd', sample.ssdUsedPct, 'disk-high')
    step('artifacts', sample.artifactUsedPct, 'quota-high')
  }

  // ------------------------------------------------------------------ NotificationFeed (EXT.drain)

  async markNotified(notificationId: string, result: 'delivered' | 'failed'): Promise<void> {
    await this.pool.query(
      `update alert_notification set state = $2, delivered_at = case when $2 = 'delivered' then now() end
        where id = $1`,
      [notificationId, result],
    )
  }

  // ------------------------------------------------------------------ probes

  livez(): { ok: boolean; late: string[] } {
    const late = this.loops
      .snapshot()
      .filter((l) => l.liveness && l.lateBy > 0)
      .map((l) => l.name)
    return { ok: late.length === 0 || this.inOutage('database'), late }
  }

  readyz(): { ok: boolean; missing: ReadyPart[] } {
    const missing = this.opts.readyParts.filter(
      (p) =>
        !this.ready.has(p) || (p === 'db' && (this.dbFailures > 0 || this.inOutage('database'))),
    )
    return { ok: missing.length === 0, missing }
  }

  private isReady(): boolean {
    return this.readyz().ok
  }

  observeHttp(route: string, seconds: number): void {
    const h = this.http.get(route) ?? { buckets: HTTP_BUCKETS.map(() => 0), sum: 0, count: 0 }
    HTTP_BUCKETS.forEach((b, i) => {
      if (seconds <= b) h.buckets[i]++
    })
    h.sum += seconds
    h.count++
    this.http.set(route, h)
  }

  /** A component registers its in-process metrics (Prometheus text) once at boot. */
  registerMetrics(name: string, source: () => string): void {
    this.metricSources.set(name, source)
  }

  metrics(): string {
    const lines = [this.metricsText]
    for (const [name, source] of this.metricSources) {
      try {
        lines.push(source())
      } catch (err) {
        this.logger.warn(`metrics source ${name} failed: ${errorMessage(err)}`)
      }
    }
    lines.push('# TYPE wb_http_request_seconds histogram')
    for (const [route, h] of this.http) {
      HTTP_BUCKETS.forEach((b, i) =>
        lines.push(
          `wb_http_request_seconds_bucket{route="${esc(route)}",le="${b}"} ${h.buckets[i]}`,
        ),
      )
      lines.push(`wb_http_request_seconds_bucket{route="${esc(route)}",le="+Inf"} ${h.count}`)
      lines.push(`wb_http_request_seconds_sum{route="${esc(route)}"} ${h.sum}`)
      lines.push(`wb_http_request_seconds_count{route="${esc(route)}"} ${h.count}`)
    }
    if (this.readyAfterS !== null) lines.push(`wb_backend_ready_seconds ${this.readyAfterS}`)
    if (this.disk) {
      lines.push(`wb_ssd_used_ratio ${this.disk.ssdUsedPct / 100}`)
      lines.push(`wb_artifact_fs_used_ratio ${this.disk.artifactUsedPct / 100}`)
    }
    lines.push(`wb_health_alert_buffer_dropped_total ${this.bufferDropped}`)
    return lines.join('\n') + '\n'
  }

  // ------------------------------------------------------------------ jobs

  /** Watchdog (HLT §4.3) + the outage-alert timer (windows open >= outageAlertAfterMin). */
  async watchdogTick(): Promise<void> {
    const dbDown = this.inOutage('database')
    for (const l of this.loops.snapshot()) {
      if (l.lateBy > 0 && !dbDown && !this.stalledRaised.has(l.name)) {
        this.stalledRaised.add(l.name)
        await this.raise(`loop:${l.name}`, 'loop-stalled', {
          lateByMs: Math.round(l.lateBy),
          intervalS: l.intervalS,
        })
      } else if (l.lateBy === 0 && this.stalledRaised.has(l.name)) {
        this.stalledRaised.delete(l.name)
        await this.recover(`loop:${l.name}`, 'loop-stalled')
      }
    }
    if (dbDown) return
    for (const [subject, at] of [...this.pendingCloses]) await this.closeOutage(subject, at)
    const { rows } = await this.pool.query<{ subject: string; opened_at: Date }>(
      `select subject, opened_at from outage_window
        where closed_at is null and subject <> 'database'
          and opened_at <= now() - make_interval(secs => $1::float8)`,
      [this.opts.outageAlertAfterMin * 60],
    )
    for (const r of rows)
      await this.raise(r.subject, 'outage', { openedAt: r.opened_at.toISOString() })
    if (performance.now() - this.lastLoopFlush >= 60_000) {
      this.lastLoopFlush = performance.now()
      const nowMs = performance.now()
      for (const l of this.loops.snapshot()) {
        await this.pool.query(
          `insert into loop_tick (loop, last_tick_at, interval_s, liveness)
           values ($1, now() - make_interval(secs => $2::float8), $3, $4)
           on conflict (loop) do update set last_tick_at = excluded.last_tick_at,
             interval_s = excluded.interval_s, liveness = excluded.liveness`,
          [l.name, (nowMs - l.lastTickMs) / 1000, Math.round(l.intervalS), l.liveness],
        )
      }
    }
  }

  /** DB probe and the dbUp / dbSuspect / dbOutage state machine (HLT §3). */
  async probeDb(): Promise<void> {
    let ok = true
    try {
      await withTimeout(this.probe(), this.opts.dbTimeoutS * 1000)
    } catch {
      ok = false
    }
    if (ok) {
      if (this.dbOutageSince) await this.endDbOutage()
      this.dbFailures = 0
      this.dbFirstFailAt = null
      this.ready.add('db')
      if (this.buffer.size > 0) await this.flushBuffer()
      return
    }
    this.dbFailures++
    this.dbFirstFailAt ??= new Date()
    if (this.dbFailures >= this.opts.dbFailuresToOutage && !this.dbOutageSince) {
      this.dbOutageSince = this.dbFirstFailAt
      this.memOutages.set('database', this.dbOutageSince)
      this.logger.error(`database outage since ${this.dbOutageSince.toISOString()}; loops pause`)
    }
    // Past the threshold every buffered (subject, cause) gets one direct message, including ones
    // raised later in the same outage.
    if (
      this.dbOutageSince &&
      Date.now() - this.dbOutageSince.getTime() >= this.opts.outageAlertAfterMin * 60_000
    ) {
      if (!this.dbOutageSentDirect) {
        this.dbOutageSentDirect = true
        this.bufferAlert(
          'database',
          'outage',
          { since: this.dbOutageSince.toISOString() },
          this.dbOutageSince,
        )
      }
      for (const b of this.buffer.values()) {
        if (b.sentDirect) continue
        b.sentDirect = true
        await this.sendDirect(
          b.subject,
          b.cause,
          `${b.cause}: ${b.subject} since ${b.since.toISOString()}`,
          'open',
        )
      }
    }
  }

  private async endDbOutage(): Promise<void> {
    const since = this.dbOutageSince as Date
    this.memOutages.delete('database')
    this.dbOutageSince = null
    try {
      await this.pool.query(
        `insert into outage_window (subject, opened_at, closed_at, source) values ('database', $1, now(), 'db-probe')`,
        [since],
      )
    } catch (err) {
      this.logger.error(`database outage window not written: ${errorMessage(err)}`)
    }
    const dbAlert = this.buffer.get(`database\u0000outage`)
    if (dbAlert) {
      this.buffer.delete(`database\u0000outage`)
      await this.writeBuffered(dbAlert, true)
      await this.sendDirect(
        'database',
        'outage',
        `recovered: database (down since ${since.toISOString()})`,
        'close',
      )
    }
    this.dbOutageSentDirect = false
  }

  private async flushBuffer(): Promise<void> {
    for (const [key, b] of [...this.buffer]) {
      try {
        await this.writeBuffered(b, false)
        this.buffer.delete(key)
      } catch (err) {
        this.logger.error(`buffered alert not flushed: ${errorMessage(err)}`)
        return
      }
    }
  }

  // Writes a buffered alert with its real `since`; a directly sent one is recorded as such.
  private async writeBuffered(b: Buffered, recovered: boolean): Promise<void> {
    await this.pool.query(
      `with ins as (
         insert into health_alert (subject, cause, since, last_seen, recovered_at, notify, runbook_url, evidence, buffered)
         values ($1, $2, $3, $4, case when $8 then now() end, $5, $6, $7, true)
         on conflict (subject, cause) where recovered_at is null
         do update set last_seen = excluded.last_seen, evidence = excluded.evidence
         returning id, (xmax = 0) as opened)
       insert into alert_notification (alert_id, kind, state, delivered_at)
       select id, k.kind, $9, case when $9 = 'direct' then now() end
         from ins, unnest(case when $8 then array['open','close'] else array['open'] end) as k(kind)
        where ins.opened`,
      [
        b.subject,
        b.cause,
        b.since,
        b.lastSeen,
        ALERT_CAUSES[b.cause].audience,
        runbookUrl(b.cause, b.subject),
        JSON.stringify(b.evidence),
        recovered,
        b.sentDirect ? 'direct' : 'pending',
      ],
    )
  }

  private bufferAlert(
    subject: string,
    cause: AlertCause,
    evidence: Record<string, unknown>,
    since = new Date(),
  ): { alertId: string; opened: boolean } {
    const key = `${subject}\u0000${cause}`
    const existing = this.buffer.get(key)
    if (existing) {
      existing.lastSeen = new Date()
      existing.evidence = evidence
      return { alertId: `buffered:${key}`, opened: false }
    }
    if (this.buffer.size >= this.opts.bufferMax) {
      const oldest = this.buffer.keys().next().value as string
      this.buffer.delete(oldest)
      this.bufferDropped++
    }
    this.buffer.set(key, {
      subject,
      cause,
      evidence,
      since,
      lastSeen: new Date(),
      sentDirect: false,
    })
    return { alertId: `buffered:${key}`, opened: true }
  }

  private async sendDirect(
    subject: string,
    cause: AlertCause,
    text: string,
    kind: 'open' | 'close',
  ): Promise<void> {
    if (!this.sender) {
      this.logger.error(`no direct sender configured; lost: ${text}`)
      return
    }
    const msg = {
      dedupeKey: `hlt:${subject}:${cause}:${kind}`,
      audience: ALERT_CAUSES[cause].audience,
      subject: `[workbench] ${cause}: ${subject}`,
      text: `${text}\nrunbook: ${runbookUrl(cause, subject)}`,
    }
    for (let i = 0; i < this.opts.directTries; i++) {
      try {
        const r = await withTimeout(this.sender.deliver(msg), this.opts.directTimeoutS * 1000)
        if (r !== 'transient') return
      } catch (err) {
        this.logger.warn(`direct send try ${i + 1} failed: ${errorMessage(err)}`)
      }
    }
  }

  /** Backup probe: reads STO's backup_run_v (HLT §4.3). */
  async backupProbe(): Promise<void> {
    if (this.inOutage('database')) return
    const { rows: present } = await this.pool.query<{ v: string | null }>(
      `select to_regclass('backup_run_v')::text as v`,
    )
    if (!present[0].v) return
    const { rows: dump } = await this.pool.query<{ ok: boolean; last_failed: boolean }>(
      `select exists (select 1 from backup_run_v where kind = 'dump' and state = 'succeeded'
                        and finished_at > now() - make_interval(hours => $1)) as ok,
              coalesce((select state = 'failed' from backup_run_v where kind = 'dump'
                         order by started_at desc limit 1), false) as last_failed`,
      [this.opts.backupMaxAgeH],
    )
    if (dump[0].ok) {
      await this.recover('backup', 'backup-missing')
      await this.recover('backup', 'backup-failed')
    } else if (dump[0].last_failed) {
      await this.raise('backup', 'backup-failed', { maxAgeH: this.opts.backupMaxAgeH })
    } else {
      await this.raise('backup', 'backup-missing', { maxAgeH: this.opts.backupMaxAgeH })
    }
    const { rows: drill } = await this.pool.query<{ fresh: boolean; last_failed: boolean }>(
      `select exists (select 1 from backup_run_v where kind = 'drill' and state = 'succeeded'
                        and finished_at > now() - make_interval(days => $1)) as fresh,
              coalesce((select state = 'failed' from backup_run_v where kind = 'drill'
                         order by started_at desc limit 1), false) as last_failed`,
      [this.opts.drillMaxAgeDays],
    )
    if (drill[0].last_failed) await this.raise('backup', 'drill-failed', {})
    else await this.recover('backup', 'drill-failed')
    if (!drill[0].fresh)
      await this.raise('backup', 'drill-stale', { maxAgeDays: this.opts.drillMaxAgeDays })
    else await this.recover('backup', 'drill-stale')
  }

  /** 60 s metrics job over owner views (HLT §4.5); views of components not built yet are skipped. */
  async metricsJob(): Promise<void> {
    if (this.inOutage('database')) return
    const out: string[] = []
    const q = async <T extends object>(sql: string, params: unknown[] = []) =>
      (await this.pool.query<T>(sql, params)).rows
    const has = async (rel: string) =>
      (await q<{ v: string | null }>(`select to_regclass($1)::text as v`, [rel]))[0].v !== null

    out.push('# TYPE wb_health_alerts_open gauge')
    for (const r of await q<{ cause: string; n: number }>(
      `select cause, count(*)::int as n from health_alert where recovered_at is null group by cause`,
    ))
      out.push(`wb_health_alerts_open{cause="${esc(r.cause)}"} ${r.n}`)
    out.push('# TYPE wb_outage_window_open gauge')
    for (const r of await q<{ subject: string }>(
      `select subject from outage_window where closed_at is null`,
    )) {
      out.push(`wb_outage_window_open{subject="${esc(r.subject)}"} 1`)
    }

    // Q-019: an agent-failure count inside an OutageWindow must stay 0.
    if (await has('counter_event')) {
      const [r] = await q<{ n: number }>(
        `select count(*)::int as n from counter_event e
          where e.event = 'agent-failure' and exists (
            select 1 from outage_window w
             where e.at between w.opened_at and coalesce(w.closed_at, now()))`,
      )
      out.push(`wb_agent_failures_in_outage_total ${r.n}`)
      await this.evalObjective('Q-019', r.n, r.n === 0)
    }
    if (await has('dispatch_deferral')) {
      out.push('# TYPE wb_dispatch_deferred_total counter')
      for (const r of await q<{ cause: string; n: number }>(
        `select coalesce(cause->>'kind', cause::text) as cause, sum(rounds)::int as n from dispatch_deferral group by 1`,
      ))
        out.push(`wb_dispatch_deferred_total{cause="${esc(r.cause)}"} ${r.n}`)
    }
    if ((await has('effect_execution')) && (await has('outbox'))) {
      const [r] = await q<{ age: number | null }>(
        `select extract(epoch from now() - min(o.created_at))::float8 as age
           from effect_execution e join outbox o on o.id = e.id
          where e.state in ('pending','inFlight','confirming')`,
      )
      const age = r.age ?? 0
      out.push(`wb_outbox_oldest_pending_age_seconds ${age}`)
      if (age > 30 * 60)
        await this.raise('outbox', 'outbox-stuck', { oldestPendingS: Math.round(age) })
      else await this.recover('outbox', 'outbox-stuck')
    }
    // Alert delivery objective: 99 % of open notifications delivered within 60 s over 7 days.
    const [d] = await q<{ total: number; fast: number }>(
      `select count(*)::int as total,
              count(*) filter (where delivered_at is not null and delivered_at - created_at <= interval '60 seconds')::int as fast
         from alert_notification where kind = 'open' and state <> 'direct' and created_at > now() - interval '7 days'
          and created_at < now() - interval '60 seconds'`,
    )
    if (d.total > 0)
      await this.evalObjective('alert-delivery', d.fast / d.total, d.fast / d.total >= 0.99)
    this.metricsText = out.join('\n')
  }

  private async evalObjective(objective: string, value: number, met: boolean): Promise<void> {
    try {
      await this.pool.query(
        `insert into objective_eval (objective, at, value, met) values ($1, now(), $2, $3) on conflict do nothing`,
        [objective, value, met],
      )
    } catch (err) {
      this.logger.error(`objective ${objective} not recorded: ${errorMessage(err)}`)
    }
    if (met) await this.recover(objective, 'objective-breached')
    else await this.raise(objective, 'objective-breached', { value })
  }
}

function esc(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timeout after ${ms} ms`)), ms)
    }),
  ]).finally(() => clearTimeout(timer))
}
