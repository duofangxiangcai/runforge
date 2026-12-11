import type { Pool } from 'pg'
import { errorMessage } from '../../core/util/error-message'
import type { ArtifactStore } from './artifact.store'
import { ARTIFACT_DATA_CLASSES, type Retention } from './retention'

// STO §10 metrics for HLT's /api/metrics: wb_artifacts_reclaimed_total{class}, wb_upload_refused_total{reason}
// (in-process counters) and wb_reclaim_backlog{class}, wb_backup_age_seconds, wb_restore_seconds (from the
// tables, refreshed by `refresh()` every 60 s). wb_ssd_used_ratio / wb_artifact_fs_used_ratio are HLT's.
const esc = (s: string): string => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')

export class StoMetrics {
  private gauges = ''

  constructor(
    private readonly retention: Retention,
    private readonly store: ArtifactStore,
  ) {}

  async refresh(pool: Pool): Promise<void> {
    const out: string[] = ['# TYPE wb_reclaim_backlog gauge']
    for (const [cls, classes] of Object.entries(ARTIFACT_DATA_CLASSES)) {
      const { rows } = await pool.query<{ n: string }>(
        `select count(*) as n from artifact a join retention_policy p on p.data_class = $2
          where a.state = 'stored' and a.class = any($1) and a.ttl_from < now() - make_interval(days => p.days)
            and not exists (select 1 from artifact_ref r where r.artifact_id = a.id)`,
        [classes, cls],
      )
      out.push(`wb_reclaim_backlog{class="${esc(cls)}"} ${rows[0].n}`)
    }
    const age = await pool.query<{ age: number | null; restore: number | null }>(
      `select (select extract(epoch from now() - max(finished_at))::float8 from backup_run where kind = 'dump' and state = 'succeeded') as age,
              (select restore_seconds from backup_run where kind = 'drill' and state = 'succeeded' order by started_at desc limit 1) as restore`,
    )
    out.push('# TYPE wb_backup_age_seconds gauge')
    if (age.rows[0].age !== null) out.push(`wb_backup_age_seconds ${age.rows[0].age}`)
    out.push('# TYPE wb_restore_seconds gauge')
    if (age.rows[0].restore !== null) out.push(`wb_restore_seconds ${age.rows[0].restore}`)
    this.gauges = out.join('\n')
  }

  safeRefresh(pool: Pool): Promise<void> {
    return this.refresh(pool).catch((err) => {
      this.gauges = `# sto metrics refresh failed: ${errorMessage(err).replace(/\n/g, ' ')}`
    })
  }

  text(): string {
    const out = ['# TYPE wb_artifacts_reclaimed_total counter']
    for (const [cls, n] of this.retention.reclaimedTotal)
      out.push(`wb_artifacts_reclaimed_total{class="${esc(cls)}"} ${n}`)
    out.push('# TYPE wb_upload_refused_total counter')
    for (const [why, n] of this.store.refusedTotal)
      out.push(`wb_upload_refused_total{reason="${esc(why)}"} ${n}`)
    return `${out.join('\n')}\n${this.gauges}`
  }
}
