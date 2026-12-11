import type { Queryable } from '../../../../engine/shell'
import { failedRead } from '../port-support'
import type { CallContext, DbTime, PortRead } from '../types'

// CiCauseSource (EXT §2.3): an adapter over CIO's read-only view ci_cause_current(pipeline_id,
// project, sha, mr_iid, cause, decided_at, version[, jobs]). A DB read, not a call. `absent` while
// CIO has not decided (or is down): never green. Before CIO publishes the view: port-unconfigured.

export type CiCauseName =
  | 'green'
  | 'retry'
  | 'transient'
  | 'infra'
  | 'target-red'
  | 'code'
  | 'unclear'

export interface CiCauseRecord {
  sha: string
  pipelineId: number
  mrIid?: number
  cause: CiCauseName
  jobs: Array<{ name: string; status: string; errorKind?: string }>
  attributedAt: string
  version?: number
}

// Without a sha (PKT merge-mr: the CI conclusion of an MR it only knows by iid / source branch), the
// newest decided pipeline of that MR, else of that source branch (CIO's ci_cause_current.source_branch).
export interface CiCauseSelector {
  project: string
  of: 'mrHead' | 'mergeCommit'
  sha: string | null
  mrIid?: number
  sourceBranch?: string
}

export interface CiCauseSource {
  read(pipelineId: number, ctx: CallContext): Promise<PortRead<CiCauseRecord>>
  // Newest decided record for a commit (the MR head or the merge commit; A-7).
  current(sel: CiCauseSelector, ctx: CallContext): Promise<PortRead<CiCauseRecord>>
}

export const CI_CAUSE_SOURCE = Symbol('CI_CAUSE_SOURCE')

export class DbCiCauseSource implements CiCauseSource {
  constructor(
    private readonly pool: Queryable | null,
    private readonly dbNow: () => Promise<DbTime>,
  ) {}

  read(pipelineId: number, _ctx: CallContext): Promise<PortRead<CiCauseRecord>> {
    return this.one(
      'read',
      `select to_jsonb(c) as r from ci_cause_current c where c.pipeline_id = $1 limit 1`,
      [pipelineId],
    )
  }

  current(sel: CiCauseSelector, _ctx: CallContext): Promise<PortRead<CiCauseRecord>> {
    if (!sel.sha && sel.mrIid !== undefined) {
      return this.one(
        'current',
        `select to_jsonb(c) as r from ci_cause_current c where c.project = $1 and c.mr_iid = $2 order by c.pipeline_id desc limit 1`,
        [sel.project, sel.mrIid],
      )
    }
    if (!sel.sha && sel.sourceBranch) {
      return this.one(
        'current',
        `select to_jsonb(c) as r from ci_cause_current c where c.project = $1 and c.source_branch = $2 order by (c.mr_iid is null), c.pipeline_id desc limit 1`,
        [sel.project, sel.sourceBranch],
      )
    }
    if (!sel.sha) return Promise.resolve({ kind: 'absent', why: 'not-yet' })
    return this.one(
      'current',
      `select to_jsonb(c) as r from ci_cause_current c where c.project = $1 and c.sha = $2 order by c.decided_at desc limit 1`,
      [sel.project, sel.sha],
    )
  }

  private async one(op: string, sql: string, params: unknown[]): Promise<PortRead<CiCauseRecord>> {
    if (!this.pool)
      return failedRead(
        'gitlab-read',
        `ciCause.${op}`,
        'core/plugin-host:port-unconfigured',
        'no database',
      )
    try {
      const { rows } = await this.pool.query<{ r: Record<string, unknown> }>(sql, params)
      const r = rows[0]?.r
      if (!r) return { kind: 'absent', why: 'not-yet' }
      return {
        kind: 'content',
        value: toRecord(r),
        observedAt: await this.dbNow(),
        fromCache: false,
      }
    } catch (err) {
      if ((err as { code?: string }).code === '42P01') {
        return failedRead(
          'gitlab-read',
          `ciCause.${op}`,
          'core/plugin-host:port-unconfigured',
          'ci_cause_current is not present (CIO not installed)',
        )
      }
      return failedRead(
        'gitlab-read',
        `ciCause.${op}`,
        'core/external:transient',
        (err as Error).message,
      )
    }
  }
}

export function toRecord(r: Record<string, unknown>): CiCauseRecord {
  return {
    sha: String(r.sha ?? ''),
    pipelineId: Number(r.pipeline_id),
    ...(r.mr_iid !== null && r.mr_iid !== undefined ? { mrIid: Number(r.mr_iid) } : {}),
    cause: String(r.cause) as CiCauseName,
    jobs: Array.isArray(r.jobs) ? (r.jobs as CiCauseRecord['jobs']) : [],
    attributedAt: String(r.decided_at ?? ''),
    ...(r.version !== null && r.version !== undefined ? { version: Number(r.version) } : {}),
  }
}
