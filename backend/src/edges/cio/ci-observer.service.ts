import { Logger } from '@nestjs/common'
import type { Pool } from 'pg'
import { errorMessage } from '../../core/util/error-message'
import type { GitHostPort, JobFacts, PipelineFacts } from '../ext/ports/gitlab/git-host.port'
import type { CallContext, DbTime } from '../ext/ports/types'
import { attribute, FINISHED, failedJobs, mrIidOfRef, type Attribution } from './attribute'
import type { CiCause, CiEvidence, CioConfig } from './cio.types'
import { HOUR_MS } from '../../core/util/duration'

// CIO observer (CIO §2–§4), merged into the backend process. Copied from the old standalone
// ci-observer cycle (ci-observer/cycle.ts) and the backend half of ci-verdict: the watch list per Run
// is gone (CIO watches every pipeline of the observed projects, no Run ids), GitLab is read through
// EXT GitHostPort (breaker, retry budget, cache), the decision is a versioned row (K-395) instead of
// a POST to the backend, and the model "ask" step is replaced by R7 `unclear`.

export type CioHealth = {
  raise(
    subject: string,
    cause: 'read-failed' | 'credential-rejected' | 'ci-cause-stale',
    evidence: Record<string, unknown>,
  ): Promise<unknown>
  recover(
    subject: string,
    cause: 'read-failed' | 'credential-rejected' | 'ci-cause-stale',
  ): Promise<unknown>
}

export interface TickResult {
  observed: number
  decided: number
  reruns: number
}

interface Row {
  cause: CiCause
  evidence: CiEvidence
  reruns: number
  version: number
}

export type WriteResult = 'inserted' | 'updated' | 'unchanged' | 'lost'

const CTX: CallContext = { correlation: {} }
const sameIds = (a: CiEvidence, b: CiEvidence) =>
  a.failedJobs.map((j) => j.id).join(',') === b.failedJobs.map((j) => j.id).join(',')

export class CiObserver {
  private readonly log = new Logger('cio')
  private readonly failures = new Map<string, number>()
  // Finished pipelines this process could not decide (jobs unreadable, write lost), with first sight.
  private readonly undecided = new Map<number, number>()
  private running = false

  constructor(
    private readonly pool: Pool,
    private readonly git: GitHostPort,
    private readonly health: CioHealth,
    private readonly cfg: CioConfig,
    private readonly now: () => number = Date.now,
  ) {}

  async projects(): Promise<string[]> {
    const set = new Set(this.cfg.projects)
    const reg = await this.pool.query<{ ok: boolean }>(
      `select to_regclass('project_repository') is not null as ok`,
    )
    if (reg.rows[0]?.ok) {
      const { rows } = await this.pool.query<{ repo: string }>(
        `select distinct repo from project_repository where role = 'write'`,
      )
      for (const r of rows) set.add(r.repo)
    }
    return [...set].sort()
  }

  /** CIO is shed with the satellites (O §6.5 step 1): CAP's shed level >= 1 pauses the tick. */
  async shed(): Promise<boolean> {
    const v = await this.pool.query<{ ok: boolean }>(
      `select to_regclass('v_shed_level') is not null as ok`,
    )
    if (!v.rows[0]?.ok) return false
    const { rows } = await this.pool.query<{ level: number }>(
      `select level from v_shed_level limit 1`,
    )
    return (rows[0]?.level ?? 0) >= 1
  }

  async tick(): Promise<TickResult> {
    const out: TickResult = { observed: 0, decided: 0, reruns: 0 }
    if (this.running) return out
    this.running = true
    try {
      if (await this.shed()) return out
      for (const project of await this.projects()) {
        try {
          const r = await this.tickProject(project)
          out.observed += r.observed
          out.decided += r.decided
          out.reruns += r.reruns
        } catch (err) {
          this.log.warn(`cycle error project=${project}: ${errorMessage(err)}`)
        }
      }
      await this.checkStale()
      return out
    } finally {
      this.running = false
    }
  }

  async tickProject(project: string): Promise<TickResult> {
    const out: TickResult = { observed: 0, decided: 0, reruns: 0 }
    this.openMrs = new Map()
    const wm = await this.watermark(project)
    const r = await this.git.readPipelines(project, { updatedAfter: wm }, CTX)
    if (r.kind === 'failed') {
      await this.readFailed(project, r.reason, r.evidence.error)
      return out
    }
    await this.readOk(project)
    const pipelines = r.kind === 'content' ? r.value : []
    let oldestOpen: string | null = null
    let newest: string | null = null
    for (const p of pipelines) {
      out.observed++
      if (!newest || p.updatedAt > newest) newest = p.updatedAt
      let settled = false
      try {
        const d = await this.observe(project, p)
        if (d.written) out.decided++
        out.reruns += d.reruns
        settled = d.settled
      } catch (err) {
        this.log.warn(`pipeline error project=${project} pipelineId=${p.id}: ${errorMessage(err)}`)
      }
      if (!settled && (!oldestOpen || p.updatedAt < oldestOpen)) oldestOpen = p.updatedAt
    }
    // Advance only to the oldest pipeline still undecided (CIO §4 tick).
    const next = oldestOpen ? new Date(Date.parse(oldestOpen) - 1000).toISOString() : newest
    if (next && next > wm)
      await this.pool.query(
        `insert into cio_watermark (project, at) values ($1, $2) on conflict (project) do update set at = excluded.at`,
        [project, next],
      )
    return out
  }

  /** One pipeline: attribute, versioned write, rerun when the winner of the write says retry. */
  async observe(
    project: string,
    p: PipelineFacts,
  ): Promise<{ written: boolean; reruns: number; settled: boolean }> {
    if (!FINISHED.has(p.status)) {
      this.undecided.delete(p.id)
      return { written: false, reruns: 0, settled: false }
    }
    const jobsRead = await this.git.readJobs(project, p.id, { correlation: {}, fresh: true })
    if (jobsRead.kind !== 'content') {
      if (!this.undecided.has(p.id)) this.undecided.set(p.id, this.now())
      return { written: false, reruns: 0, settled: false }
    }
    const jobs = jobsRead.value
    // A branch pipeline is attributed to the open MR of that source branch when there is one, so a
    // caller that knows only the MR (or its branch) finds the conclusion (PKT merge-mr).
    const mrIid = mrIidOfRef(p.ref) ?? (await this.openMrOf(project, p.ref))
    const sourceBranch =
      mrIidOfRef(p.ref) !== undefined ? await this.sourceBranchOf(project, mrIid!) : p.ref
    let baseline: ReadonlySet<string> | null | undefined
    const decide = async (cur: Row | null): Promise<{ a: Attribution; reruns: number }> => {
      const reruns = cur?.reruns ?? 0
      const input = {
        pipeline: p,
        jobs,
        reruns,
        maxReruns: this.cfg.maxRerunsPerJob,
        testStages: this.cfg.testStages,
        baselineFailed: null as ReadonlySet<string> | null,
      }
      let a = attribute(input) as Attribution
      if (
        (a.cause === 'code' || a.cause === 'unclear') &&
        mrIid !== undefined &&
        a.evidence.failedJobs.length > 0
      ) {
        if (baseline === undefined) baseline = await this.baseline(project, mrIid)
        if (baseline) a = attribute({ ...input, baselineFailed: baseline }) as Attribution
      }
      // The same failed attempt seen again while its rerun is pending: no second rerun (dedupe).
      if (a.cause === 'retry' && cur?.cause === 'retry' && sameIds(cur.evidence, a.evidence))
        return { a: { cause: 'retry', evidence: cur.evidence }, reruns }
      return { a, reruns: a.cause === 'retry' ? reruns + 1 : reruns }
    }
    const w = await this.write(
      { pipelineId: p.id, project, sha: p.sha, ref: p.ref, mrIid, sourceBranch },
      decide,
    )
    if (w.result === 'lost') {
      if (!this.undecided.has(p.id)) this.undecided.set(p.id, this.now())
      return { written: false, reruns: 0, settled: false }
    }
    this.undecided.delete(p.id)
    let reruns = 0
    // Always on `retry`, not only when this tick wrote it: a retry whose call failed after the write is sent again on
    // the next observation (retryJob is idempotent per job: a job already retried is answered, not retried twice).
    if (w.cause === 'retry') {
      for (const j of w.evidence.failedJobs) {
        const res = await this.git.retryJob(project, j.id, {
          idempotencyKey: `cio:${p.id}:${j.id}:${w.reruns}`,
          scope: { repositories: [project], refPatterns: ['**'] },
          correlation: {},
        })
        if (res.kind === 'applied') reruns++
        else
          this.log.warn(
            `retryJob refused project=${project} pipelineId=${p.id} job=${j.id}: ${res.kind}`,
          )
      }
    }
    if (w.result !== 'unchanged') {
      this.log.log(
        `decided project=${project} pipelineId=${p.id} mrIid=${mrIid ?? ''} cause=${w.cause} rule=${w.evidence.rule}`,
      )
    }
    return { written: w.result !== 'unchanged', reruns, settled: w.cause !== 'retry' }
  }

  /**
   * K-395 inv 2: `UPDATE … version = version + 1 WHERE version = $expect`; zero rows → reread,
   * recompute, at most 3 tries in this tick, else left to the next tick ('lost').
   */
  async write(
    key: {
      pipelineId: number
      project: string
      sha: string
      ref: string
      mrIid?: number
      sourceBranch?: string | null
    },
    decide: (cur: Row | null) => Promise<{ a: Attribution; reruns: number }>,
  ): Promise<{ result: WriteResult; cause?: CiCause; evidence: CiEvidence; reruns: number }> {
    for (let i = 0; i < 3; i++) {
      const { rows } = await this.pool.query<Row>(
        `select cause, evidence, reruns, version from ci_cause where pipeline_id = $1`,
        [key.pipelineId],
      )
      const cur = rows[0] ?? null
      const { a, reruns } = await decide(cur)
      if (!cur) {
        const ins = await this.pool.query(
          `insert into ci_cause (pipeline_id, project, sha, ref, mr_iid, cause, evidence, reruns, source_branch)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict (pipeline_id) do nothing`,
          [
            key.pipelineId,
            key.project,
            key.sha,
            key.ref,
            key.mrIid ?? null,
            a.cause,
            JSON.stringify(a.evidence),
            reruns,
            key.sourceBranch ?? null,
          ],
        )
        if (ins.rowCount === 1)
          return { result: 'inserted', cause: a.cause, evidence: a.evidence, reruns }
        continue
      }
      if (
        cur.cause === a.cause &&
        cur.reruns === reruns &&
        sameIds(cur.evidence, a.evidence) &&
        cur.evidence.rule === a.evidence.rule
      ) {
        return { result: 'unchanged', cause: cur.cause, evidence: cur.evidence, reruns }
      }
      const upd = await this.pool.query(
        `update ci_cause set cause = $2, evidence = $3, reruns = $4, sha = $5, decided_at = now(), version = version + 1,
                source_branch = coalesce($7, source_branch), mr_iid = coalesce($8, mr_iid)
          where pipeline_id = $1 and version = $6`,
        [
          key.pipelineId,
          a.cause,
          JSON.stringify(a.evidence),
          reruns,
          key.sha,
          cur.version,
          key.sourceBranch ?? null,
          key.mrIid ?? null,
        ],
      )
      if (upd.rowCount === 1)
        return { result: 'updated', cause: a.cause, evidence: a.evidence, reruns }
    }
    return { result: 'lost', evidence: { failedJobs: [], rule: 'lost' }, reruns: 0 }
  }

  // MR iid → source branch, memoised (a branch never changes for an MR). null = MR unreadable now.
  private readonly branches = new Map<string, string>()
  private async sourceBranchOf(project: string, iid: number): Promise<string | null> {
    const k = `${project}!${iid}`
    const hit = this.branches.get(k)
    if (hit) return hit
    const mr = await this.git.readMr({ project, iid }, CTX)
    if (mr.kind !== 'content') return null
    if (this.branches.size > 5000) this.branches.clear()
    this.branches.set(k, mr.value.sourceBranch)
    return mr.value.sourceBranch
  }

  // Branch → open MR iid, memoised for one tick (an MR opened later is seen on the next tick).
  private openMrs = new Map<string, number | undefined>()
  private async openMrOf(project: string, branch: string): Promise<number | undefined> {
    const k = `${project}#${branch}`
    if (this.openMrs.has(k)) return this.openMrs.get(k)
    const r = await this.git.listMrs(project, { state: 'opened', sourceBranch: branch }, CTX)
    const iid = r.kind === 'content' ? r.value[0]?.iid : undefined
    this.openMrs.set(k, iid)
    return iid
  }

  /** R5 baseline: job names that failed on the head pipeline of the MR's target branch. */
  private async baseline(project: string, mrIid: number): Promise<ReadonlySet<string> | null> {
    const mr = await this.git.readMr({ project, iid: mrIid }, CTX)
    if (mr.kind !== 'content') return null
    const br = await this.git.readBranch(project, mr.value.targetBranch, CTX)
    if (br.kind !== 'content') return null
    const ps = await this.git.readPipelines(project, { sha: br.value.headSha }, CTX)
    if (ps.kind !== 'content') return null
    const head = ps.value.filter((x) => FINISHED.has(x.status)).sort((a, b) => b.id - a.id)[0]
    if (!head) return null
    const jobs = await this.git.readJobs(project, head.id, CTX)
    if (jobs.kind !== 'content') return null
    return new Set(failedJobs(jobs.value as JobFacts[]).map((j) => j.name))
  }

  private async watermark(project: string): Promise<DbTime> {
    const { rows } = await this.pool.query<{ at: string }>(
      `select to_char(at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at from cio_watermark where project = $1`,
      [project],
    )
    return (rows[0]?.at ??
      new Date(this.now() - this.cfg.firstWatermarkHours * HOUR_MS).toISOString()) as DbTime
  }

  private async readFailed(project: string, reason: string, error: string): Promise<void> {
    const n = (this.failures.get(project) ?? 0) + 1
    this.failures.set(project, n)
    this.log.warn(`readPipelines failed project=${project} (${n}x): ${reason} ${error}`)
    if (reason === 'core/external:credential-rejected')
      await this.health.raise(`cio:${project}`, 'credential-rejected', { reason, error })
    else if (n >= 3)
      await this.health.raise(`cio:${project}`, 'read-failed', { reason, error, consecutive: n })
  }

  private async readOk(project: string): Promise<void> {
    if ((this.failures.get(project) ?? 0) === 0) return
    this.failures.set(project, 0)
    await this.health.recover(`cio:${project}`, 'read-failed')
    await this.health.recover(`cio:${project}`, 'credential-rejected')
  }

  /** `ci-cause-stale`: a finished pipeline undecided for > staleAfterMin, or a rerun pending that long. */
  async checkStale(): Promise<boolean> {
    const limit = this.cfg.staleAfterMin * 60_000
    const old = [...this.undecided.values()].some((t) => this.now() - t > limit)
    const { rows } = await this.pool.query<{ n: number }>(
      `select count(*)::int as n from ci_cause where cause = 'retry' and decided_at < now() - make_interval(mins => $1)`,
      [this.cfg.staleAfterMin],
    )
    const stale = old || (rows[0]?.n ?? 0) > 0
    if (stale)
      await this.health.raise('cio', 'ci-cause-stale', {
        undecided: this.undecided.size,
        pendingReruns: rows[0]?.n ?? 0,
      })
    else await this.health.recover('cio', 'ci-cause-stale')
    return stale
  }
}
