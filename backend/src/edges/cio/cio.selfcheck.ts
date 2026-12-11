// CIO selfcheck. Run from backend/ with required env/DB: set -a && . ./.env && set +a &&
//   npx ts-node --transpile-only src/edges/cio/cio.selfcheck.ts
// Part 1 (pure): the attribution table R1..R7. Part 2 (dev DB): CiCause dedupe — one row per
// pipeline, an unchanged re-observation writes nothing, a retry decision is written once and reruns
// each job once even with two concurrent observers, versioned writes never lose a decision, the
// EXT CiCauseSource sees absent before a decision (never green) and the record after, also when
// resolved by MR iid or source branch instead of a sha. Rows use a
// random project name and are removed at the end.
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { applySchemas } from '../../engine/shell'
import type { GitHostPort, JobFacts, PipelineFacts } from '../ext/ports/gitlab/git-host.port'
import { DbCiCauseSource } from '../ext/ports/ci-cause/ci-cause.source'
import { attribute, mrIidOfRef } from './attribute'
import { CiObserver, type CioHealth } from './ci-observer.service'
import { DEFAULT_CIO_CONFIG } from './cio.types'
import { CioExternalEvidence } from './external-evidence'
import './cio.schema'

const job = (
  id: number,
  name: string,
  status: string,
  failureReason: string | null = null,
  stage = 'test',
): JobFacts => ({
  id,
  name,
  stage,
  status,
  failureReason,
  allowFailure: false,
  startedAt: null,
  finishedAt: null,
  webUrl: '',
})
const base: {
  reruns: number
  maxReruns: number
  testStages: string[]
  baselineFailed: ReadonlySet<string> | null
} = { reruns: 0, maxReruns: 2, testStages: ['test', 'build'], baselineFailed: null }

function pure(): void {
  const a = (status: string, jobs: JobFacts[], extra: Partial<typeof base> = {}) =>
    attribute({ pipeline: { status }, jobs, ...base, ...extra })
  assert.equal(a('running', []), null)
  assert.equal(a('success', [job(1, 't', 'success')])?.cause, 'green')
  assert.equal(a('success', [job(1, 't', 'success')], { reruns: 1 })?.cause, 'transient')
  assert.equal(a('failed', [job(1, 't', 'failed', 'runner_system_failure')])?.cause, 'retry')
  assert.equal(
    a('failed', [job(1, 't', 'failed', 'runner_system_failure')], { reruns: 2 })?.cause,
    'infra',
  )
  // FIX-CORE 9 (CIO §3/§4): timeout / scheduler kinds after the reruns are unclear, not infra; a failed pipeline
  // without jobs is unclear (R7), not an invented R4:unrunnable
  assert.equal(
    a('failed', [job(1, 't', 'failed', 'stuck_or_timeout_failure')], { reruns: 2 })?.cause,
    'unclear',
  )
  assert.equal(
    a('failed', [job(1, 't', 'failed', 'scheduler_failure')], { reruns: 2 })?.cause,
    'unclear',
  )
  assert.equal(a('failed', [job(1, 't', 'failed', 'api_failure')])?.cause, 'infra')
  assert.equal(a('failed', [])?.cause, 'unclear')
  assert.equal(
    a('failed', [job(1, 't', 'failed', 'script_failure')], { baselineFailed: new Set(['t']) })
      ?.cause,
    'target-red',
  )
  assert.equal(a('failed', [job(1, 't', 'failed', 'script_failure')])?.cause, 'code')
  assert.equal(
    a('failed', [job(1, 'lint', 'failed', 'script_failure', 'deploy')])?.cause,
    'unclear',
  )
  assert.equal(a('canceled', [])?.cause, 'unclear')
  // Latest attempt per name wins; allow_failure ignored.
  assert.equal(
    a('failed', [job(1, 't', 'failed', 'script_failure'), job(2, 't', 'success')])?.cause,
    'unclear',
  )
  assert.equal(mrIidOfRef('refs/merge-requests/17/head'), 17)
  console.log('pure part: ok')
}

class FakeGit {
  pipelines: PipelineFacts[] = []
  jobs = new Map<number, JobFacts[]>()
  retries: Array<{ jobId: number; key: string }> = []
  readFails = 0
  async readPipelines() {
    if (this.readFails > 0) {
      this.readFails--
      return {
        kind: 'failed',
        reason: 'core/external:transient',
        evidence: { subject: 'gitlab-read', op: 'x', error: 'boom', tries: 1, at: '' },
      }
    }
    return { kind: 'content', value: this.pipelines, observedAt: '', fromCache: false }
  }
  async readJobs(_p: string, id: number) {
    return { kind: 'content', value: this.jobs.get(id) ?? [], observedAt: '', fromCache: false }
  }
  // Like the GitLab adapter: idempotent per job (a job already retried is answered, not retried again).
  retryCalls = 0
  failRetries = 0
  async retryJob(_p: string, jobId: number, w: { idempotencyKey: string }) {
    this.retryCalls++
    if (this.failRetries > 0) {
      this.failRetries--
      return {
        kind: 'failed',
        reason: 'core/external:transient',
        evidence: { subject: 'gitlab-write', op: 'retryJob', error: 'boom', tries: 1, at: '' },
      }
    }
    if (!this.retries.some((r) => r.jobId === jobId))
      this.retries.push({ jobId, key: w.idempotencyKey })
    return { kind: 'applied', value: { newJobId: jobId + 1000 }, confirmedByReadBack: false }
  }
  async readMr(ref: { iid: number }) {
    return {
      kind: 'content',
      value: {
        iid: ref.iid,
        sourceBranch: 'feat/x',
        targetBranch: 'main',
        state: 'opened',
        headSha: 'abc',
        updatedAt: new Date(Date.now() - 120_000).toISOString(),
      },
      observedAt: '',
      fromCache: false,
    }
  }
  async readBranch() {
    return { kind: 'absent', why: 'not-found' }
  }
  approvedSinceLastPush = ['alice']
  async readApprovals() {
    return {
      kind: 'content',
      value: {
        approved: true,
        approvalsRequired: 1,
        approvalsLeft: 0,
        approvedBy: ['alice'],
        approvedSinceLastPush: this.approvedSinceLastPush,
      },
      observedAt: new Date().toISOString(),
      fromCache: false,
    }
  }
  async readMrActivity() {
    return {
      kind: 'content',
      value: { lastPushAt: new Date(Date.now() - 60_000).toISOString(), changedFiles: 1 },
      observedAt: '',
      fromCache: false,
    }
  }
  async listMrs(_p: string, f: { sourceBranch?: string }) {
    return {
      kind: 'content',
      value: f.sourceBranch === 'tool/b' ? [{ iid: 9 }] : [],
      observedAt: '',
      fromCache: false,
    }
  }
}

async function db(): Promise<void> {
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
  await applySchemas(pool, ['cio'])
  const project = `sc-cio-${randomUUID().slice(0, 8)}`
  const pid = 900_000_000 + Math.floor(Math.random() * 1_000_000)
  const alerts: string[] = []
  const health: CioHealth = {
    raise: async (s, c) => alerts.push(`+${s}:${c}`),
    recover: async (s, c) => alerts.push(`-${s}:${c}`),
  }
  const git = new FakeGit()
  const cfg = { ...DEFAULT_CIO_CONFIG, projects: [project] }
  const obs = new CiObserver(pool, git as unknown as GitHostPort, health, cfg)
  const source = new DbCiCauseSource(pool, async () => new Date().toISOString() as never)
  try {
    const p: PipelineFacts = {
      id: pid,
      sha: 'abc',
      ref: 'refs/merge-requests/5/head',
      status: 'running',
      source: null,
      createdAt: '',
      updatedAt: new Date().toISOString(),
      webUrl: '',
    }
    git.pipelines = [p]
    git.jobs.set(pid, [job(pid * 10, 'unit', 'running')])
    await obs.tickProject(project)
    assert.equal(
      (await source.current({ project, of: 'mrHead', sha: 'abc' }, { correlation: {} })).kind,
      'absent',
      'running → absent, never green',
    )

    // Failed for a runner reason: two observers race; one retry row, each job rerun once.
    p.status = 'failed'
    git.jobs.set(pid, [
      job(pid * 10, 'unit', 'failed', 'runner_system_failure'),
      job(pid * 10 + 1, 'e2e', 'failed', 'stuck_or_timeout_failure'),
    ])
    const obs2 = new CiObserver(pool, git as unknown as GitHostPort, health, cfg)
    await Promise.all([obs.observe(project, p), obs2.observe(project, p)])
    let row = (
      await pool.query(`select cause, reruns, version from ci_cause where pipeline_id = $1`, [pid])
    ).rows
    assert.equal(row.length, 1)
    assert.equal(row[0].cause, 'retry')
    assert.equal(row[0].reruns, 1)
    assert.equal(
      git.retries.length,
      2,
      `each failed job rerun exactly once (got ${git.retries.length})`,
    )
    assert.deepEqual(new Set(git.retries.map((r) => r.key)).size, 2)
    const r1 = await source.current({ project, of: 'mrHead', sha: 'abc' }, { correlation: {} })
    assert.ok(
      r1.kind === 'content' &&
        r1.value.cause === 'retry' &&
        r1.value.jobs.length === 2 &&
        r1.value.mrIid === 5,
    )

    // The same failed attempt observed again (rerun not visible yet): no write, no second rerun.
    const v0 = row[0].version
    const again = await obs.observe(project, p)
    assert.equal(again.written, false)
    assert.equal(git.retries.length, 2)
    row = (await pool.query(`select version from ci_cause where pipeline_id = $1`, [pid])).rows
    assert.equal(row[0].version, v0)

    // FIX-CORE 8h: a retry call that failed after the write is sent again on the next observation (the write is
    // 'unchanged' then); the adapter's per-job idempotency keeps every job at one rerun.
    {
      const pid2 = pid + 1
      const p2: PipelineFacts = { ...p, id: pid2 }
      git.jobs.set(pid2, [job(pid2 * 10, 'unit', 'failed', 'runner_system_failure')])
      git.failRetries = 1
      await obs.observe(project, p2)
      assert.equal(git.retries.filter((r) => r.jobId === pid2 * 10).length, 0, 'first call failed')
      const second = await obs.observe(project, p2)
      assert.equal(second.written, false, 'unchanged write')
      assert.equal(
        git.retries.filter((r) => r.jobId === pid2 * 10).length,
        1,
        'FIX-CORE 8h: retried on the next observation',
      )
      await obs.observe(project, p2)
      assert.equal(
        git.retries.filter((r) => r.jobId === pid2 * 10).length,
        1,
        'never a second rerun of the same job',
      )
      await pool.query(`delete from ci_cause where pipeline_id = $1`, [pid2])
    }

    // Reruns passed → transient, version + 1; seen twice → still one row, same version.
    p.status = 'success'
    git.jobs.set(pid, [job(pid * 10 + 5, 'unit', 'success'), job(pid * 10 + 6, 'e2e', 'success')])
    await obs.tickProject(project)
    await obs.tickProject(project)
    row = (await pool.query(`select cause, version from ci_cause where pipeline_id = $1`, [pid]))
      .rows
    assert.equal(row.length, 1)
    assert.equal(row[0].cause, 'transient')
    assert.equal(row[0].version, v0 + 1)

    // Versioned write: a stale `expect` loses and recomputes on the fresh row (K-395).
    let calls = 0
    const w = await obs.write({ pipelineId: pid, project, sha: 'abc', ref: p.ref }, async (cur) => {
      calls++
      if (calls === 1)
        await pool.query(`update ci_cause set version = version + 1 where pipeline_id = $1`, [pid])
      return {
        a: {
          cause: 'code',
          evidence: {
            failedJobs: [{ id: 1, name: 'x', stage: 'test', failureReason: 'script_failure' }],
            rule: 'R6',
          },
        },
        reruns: cur?.reruns ?? 0,
      }
    })
    assert.equal(w.result, 'updated')
    assert.equal(calls, 2)

    // Resolution without a sha (PKT merge-mr): by MR iid, by MR source branch, and a branch pipeline
    // attributed to the open MR of its branch.
    const byMr = await source.current(
      { project, of: 'mrHead', sha: null, mrIid: 5 },
      { correlation: {} },
    )
    assert.ok(byMr.kind === 'content' && byMr.value.pipelineId === pid, 'by mrIid')
    const byBranch = await source.current(
      { project, of: 'mrHead', sha: null, sourceBranch: 'feat/x' },
      { correlation: {} },
    )
    assert.ok(byBranch.kind === 'content' && byBranch.value.mrIid === 5, 'by MR source branch')
    const bp: PipelineFacts = {
      ...p,
      id: pid + 1,
      sha: 'def',
      ref: 'tool/b',
      status: 'success',
      updatedAt: new Date().toISOString(),
    }
    git.jobs.set(pid + 1, [job((pid + 1) * 10, 'unit', 'success')])
    await obs.observe(project, bp)
    const tool = await source.current(
      { project, of: 'mrHead', sha: null, sourceBranch: 'tool/b' },
      { correlation: {} },
    )
    assert.ok(
      tool.kind === 'content' &&
        tool.value.cause === 'green' &&
        tool.value.mrIid === 9 &&
        tool.value.sha === 'def',
      'branch pipeline → its open MR',
    )
    assert.equal(
      (
        await source.current(
          { project, of: 'mrHead', sha: null, sourceBranch: 'nope' },
          { correlation: {} },
        )
      ).kind,
      'absent',
    )

    // HAC external evidence: Run → MR (publish effect ref), approvals after the last push, head pipeline + CiCause.
    const runId = randomUUID()
    const fakePool = {
      query: async (sql: string, args: unknown[]) => {
        if (/from run where/.test(sql))
          return { rows: args[0] === runId ? [{ repo: project, ticket_ref: 'T-1' }] : [] }
        if (/from effect_execution/.test(sql)) return { rows: [{ external_ref: `${project}!5` }] }
        return pool.query(sql, args as unknown[])
      },
    }
    const ev = new CioExternalEvidence(fakePool as never, git as unknown as GitHostPort)
    const e1 = await ev.read({ runId, entryKey: 'e', station: 's' })
    assert.ok(e1.ok, JSON.stringify(e1))
    assert.equal(e1.mr.iid, 5)
    assert.ok(
      e1.approvedAt && Date.parse(e1.approvedAt) > Date.parse(e1.headPushedAt),
      'approved after the last push',
    )
    assert.deepEqual(e1.approvers, ['alice'])
    assert.equal(e1.headPipeline?.id, pid)
    assert.equal(e1.ciCause, 'code') // the row the versioned-write case left
    git.approvedSinceLastPush = []
    const e2 = await ev.read({ runId, entryKey: 'e', station: 's' })
    assert.ok(e2.ok && e2.approvedAt === null, 'an approval older than the push is not evidence')
    const e3 = await ev.read({ runId: randomUUID(), entryKey: 'e', station: 's' })
    assert.equal(e3.ok, false)

    // Three consecutive read failures → read-failed; success → recovered.
    git.readFails = 3
    for (let i = 0; i < 3; i++) await obs.tickProject(project)
    assert.ok(alerts.includes(`+cio:${project}:read-failed`))
    await obs.tickProject(project)
    assert.ok(alerts.includes(`-cio:${project}:read-failed`))
    console.log('db part: ok')
  } finally {
    await pool.query(`delete from ci_cause where project = $1`, [project])
    await pool.query(`delete from cio_watermark where project = $1`, [project])
    await pool.query(`drop schema if exists "${schema}" cascade`).catch(() => undefined)
    await pool.end()
  }
}

pure()
db()
  .then(() => console.log('cio selfcheck: all checks passed'))
  .catch((err) => {
    console.error(err)
    process.exit(1)
  })
