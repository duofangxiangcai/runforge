import type { Pool } from 'pg'
import type { MoveResult } from './eng.types'

// ENG §12 metrics, Prometheus text for HLT's /api/metrics (HltService.registerMetrics):
// eng_move_total{kind,result}, eng_move_duration_seconds (histogram), eng_hold_evidence_abort_total (HP2)
// in-process; eng_hold_open{reason}, eng_dispatch_deferred{cause}, eng_transition_to_dispatch_seconds
// from ENG's own tables, refreshed by `refresh()` (EngModule, every 60 s).

const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5]
const esc = (s: string): string => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')

export class EngMetrics {
  private readonly moves = new Map<string, number>()
  private readonly buckets = BUCKETS.map(() => 0)
  private sum = 0
  private count = 0
  private evidenceAborts = 0
  private gauges = ''

  observe(kind: string, res: MoveResult, seconds: number): void {
    const key = `${kind}\u0000${res.kind}`
    this.moves.set(key, (this.moves.get(key) ?? 0) + 1)
    BUCKETS.forEach((b, i) => {
      if (seconds <= b) this.buckets[i]++
    })
    this.sum += seconds
    this.count++
    if (res.kind === 'aborted' && res.why === 'holdEvidenceUnwritable') this.evidenceAborts++
  }

  async refresh(pool: Pool): Promise<void> {
    const out: string[] = []
    const holds = await pool.query<{ reason: string; n: number }>(
      `select reason, count(*)::int as n from hold where released_at is null group by reason`,
    )
    out.push('# TYPE eng_hold_open gauge')
    for (const r of holds.rows) out.push(`eng_hold_open{reason="${esc(r.reason)}"} ${r.n}`)
    const def = await pool.query<{ cause: string; n: number }>(
      `select coalesce(d.cause->>'kind', 'unknown') as cause, count(*)::int as n
         from dispatch_deferral d join run r on r.id = d.run_id and r.entry_key = d.entry_key
        where r.state in ('active','held') and r.dispatched_gen <> r.dispatch_gen group by 1`,
    )
    out.push('# TYPE eng_dispatch_deferred gauge')
    for (const r of def.rows) out.push(`eng_dispatch_deferred{cause="${esc(r.cause)}"} ${r.n}`)
    // Q-001 part: history `enter` → outbox `dispatch` row of the same Visit, last hour.
    const t = await pool.query<{ avg: number | null; max: number | null }>(
      `select avg(extract(epoch from o.created_at - h.at))::float8 as avg, max(extract(epoch from o.created_at - h.at))::float8 as max
         from run_history h join lateral (select min(created_at) as created_at from outbox o
                                           where o.run_id = h.run_id and o.entry_key = h.entry_key and o.kind = 'dispatch') o on true
        where h.kind = 'enter' and h.at > now() - interval '1 hour' and o.created_at is not null`,
    )
    out.push('# TYPE eng_transition_to_dispatch_seconds gauge')
    out.push(`eng_transition_to_dispatch_seconds{stat="avg"} ${t.rows[0]?.avg ?? 0}`)
    out.push(`eng_transition_to_dispatch_seconds{stat="max"} ${t.rows[0]?.max ?? 0}`)
    this.gauges = out.join('\n')
  }

  text(): string {
    const out: string[] = ['# TYPE eng_move_total counter']
    for (const [key, n] of this.moves) {
      const [kind, result] = key.split('\u0000')
      out.push(`eng_move_total{kind="${esc(kind)}",result="${esc(result)}"} ${n}`)
    }
    out.push('# TYPE eng_move_duration_seconds histogram')
    BUCKETS.forEach((b, i) =>
      out.push(`eng_move_duration_seconds_bucket{le="${b}"} ${this.buckets[i]}`),
    )
    out.push(`eng_move_duration_seconds_bucket{le="+Inf"} ${this.count}`)
    out.push(`eng_move_duration_seconds_sum ${this.sum}`)
    out.push(`eng_move_duration_seconds_count ${this.count}`)
    out.push('# TYPE eng_hold_evidence_abort_total counter')
    out.push(`eng_hold_evidence_abort_total ${this.evidenceAborts}`)
    if (this.gauges) out.push(this.gauges)
    return out.join('\n')
  }
}
