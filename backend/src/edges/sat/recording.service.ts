import type { Pool, PoolClient } from 'pg'
import { buildRedactor } from '../../core/security/redaction'
import type { ArtifactStore } from '../sto/artifact.store'
import type { SatSwitches } from './switches.service'

// Run recording (old workflow/recording, the live-run recording exporter). The dated, read-only
// record of one Run's traversal: everything the deployment kept about it, exported in ONE `READ
// ONLY` transaction that is rolled back (Postgres itself refuses any write), redacted against the
// environment's secrets, versioned, and flagged real (`synthetic: false`). The new model keeps that
// record in the components' own tables, so each section is "every row of a table whose `run_id`
// is the Run", found through information_schema rather than a list of names: SAT reads, never writes,
// Run state (inv 1). The export is stored as an STO artifact of class `recording` (90-day class).

export const RECORDING_FORMAT = 'example-workbench.run-recording'
export const RECORDING_VERSION = 2
const ROW_LIMIT = 2000
const SECRET_NAME = /(_TOKEN|_SECRET|_PASSWORD|_KEY)$/
const SECRET_MIN = 8

export interface RunRecording {
  format: typeof RECORDING_FORMAT
  version: typeof RECORDING_VERSION
  synthetic: boolean
  runId: string
  exportedAt: string
  sections: Record<string, { rows: unknown[]; truncated: boolean }>
}

export function recordingSecretsFromEnv(env: NodeJS.ProcessEnv): string[] {
  return Object.entries(env)
    .filter(([name, value]) => SECRET_NAME.test(name) && (value ?? '').trim().length >= SECRET_MIN)
    .map(([, value]) => (value as string).trim())
}

export type RecordingResult =
  | { kind: 'recorded'; recording: RunRecording; artifactId: string | null }
  | { kind: 'refused'; why: 'switch-off' | 'shed' | 'not-found' }

export class RecordingService {
  constructor(
    private readonly pool: Pool,
    private readonly switches: SatSwitches,
    private readonly artifacts: Pick<ArtifactStore, 'put'> | null,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  async exportRun(runId: string, opts: { store?: boolean } = {}): Promise<RecordingResult> {
    const g = await this.switches.gate('recording')
    if (!g.open) return { kind: 'refused', why: g.why }
    const c = await this.pool.connect()
    let rec: RunRecording | null
    try {
      await c.query('begin transaction read only')
      rec = await this.read(c, runId)
    } finally {
      await c.query('rollback').catch(() => undefined)
      c.release()
    }
    if (!rec) return { kind: 'refused', why: 'not-found' }
    let artifactId: string | null = null
    if (opts.store !== false && this.artifacts) {
      const ticket = (rec.sections.run?.rows[0] as { ticket_ref?: string } | undefined)?.ticket_ref
      const put = await this.artifacts.put({
        attemptId: `recording:${runId}`,
        phase: 'recording',
        name: `recording-${rec.exportedAt.replace(/[:.]/g, '-')}.json`,
        class: 'recording',
        runId,
        body: Buffer.from(JSON.stringify(rec)),
        ...(ticket ? { ticketRef: ticket } : {}),
      })
      artifactId = put.kind === 'stored' ? put.ref.id : null
    }
    return { kind: 'recorded', recording: rec, artifactId }
  }

  private async read(c: PoolClient, runId: string): Promise<RunRecording | null> {
    const run = await c.query(`select to_jsonb(r) as j from run r where r.id = $1`, [runId])
    if (!run.rows[0]) return null
    const redact = buildRedactor(recordingSecretsFromEnv(this.env))
    const clean = (v: unknown): unknown => JSON.parse(redact(JSON.stringify(v)))
    const sections: RunRecording['sections'] = {
      run: { rows: [clean(run.rows[0].j)], truncated: false },
    }
    const { rows: tables } = await c.query<{ table_name: string; kind: string }>(
      `select c.table_name, t.table_type as kind from information_schema.columns c
         join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
        where c.table_schema = current_schema() and c.column_name = 'run_id' and t.table_type = 'BASE TABLE'
        order by c.table_name`,
    )
    for (const { table_name } of tables) {
      const q = `"${table_name.replace(/"/g, '""')}"`
      const { rows } = await c.query<{ j: unknown }>(
        `select to_jsonb(t) as j from ${q} t where t.run_id::text = $1 limit ${ROW_LIMIT + 1}`,
        [runId],
      )
      if (rows.length === 0) continue
      sections[table_name] = {
        rows: rows.slice(0, ROW_LIMIT).map((r) => clean(r.j)),
        truncated: rows.length > ROW_LIMIT,
      }
    }
    const now = await c.query<{ t: string }>(
      `select to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as t`,
    )
    return {
      format: RECORDING_FORMAT,
      version: RECORDING_VERSION,
      synthetic: false,
      runId,
      exportedAt: now.rows[0].t,
      sections,
    }
  }
}
