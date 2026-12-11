import type { JobFacts, PipelineFacts } from '../ext/ports/gitlab/git-host.port'
import type { CiCause, CiEvidence, CiFailedJob } from './cio.types'

// The CIO attribution table (CIO §4), pure. Adapted from the old ci-observer ladder
// (ci-observer/ladder.ts judge/pickJobs): the model "ask" step is gone, an undecided pipeline is
// `unclear` (R7), and reruns are counted per pipeline with a ceiling instead of "retried once".

export const FINISHED = new Set(['success', 'failed', 'canceled', 'skipped'])
// R2: a rerun can help.
export const RERUNNABLE_REASONS = new Set([
  'runner_system_failure',
  'stuck_or_timeout_failure',
  'scheduler_failure',
  'job_execution_timeout',
])
// R4 (CIO §4): GitLab named an infrastructure failure of its own. Timeout / scheduler kinds are not here: after
// their reruns are spent they are `unclear` (CIO §3: rerun budget spent and still red → unclear).
export const INFRA_REASONS = new Set([
  'runner_system_failure',
  'data_integrity_failure',
  'api_failure',
])
export const MAX_JOBS = 5

export interface AttributeInput {
  pipeline: Pick<PipelineFacts, 'status'>
  jobs: JobFacts[]
  reruns: number // rerun rounds already requested for this pipeline
  maxReruns: number
  testStages: string[]
  // Job name -> failed on the target branch head pipeline; null = baseline unreadable / none.
  baselineFailed: ReadonlySet<string> | null
}

export type Attribution = { cause: CiCause; evidence: CiEvidence }

/** Still-failed jobs (latest attempt per name, allow_failure excluded), in stage order (job id), at most 5. */
export function failedJobs(jobs: JobFacts[]): CiFailedJob[] {
  const latest = new Map<string, JobFacts>()
  for (const j of jobs) {
    const prev = latest.get(j.name)
    if (!prev || j.id > prev.id) latest.set(j.name, j)
  }
  return [...latest.values()]
    .filter((j) => j.status === 'failed' && !j.allowFailure)
    .sort((a, b) => a.id - b.id)
    .map((j) => ({
      id: j.id,
      name: j.name,
      stage: j.stage,
      failureReason: j.failureReason ?? 'unknown_failure',
    }))
}

/** null while the pipeline still runs: no row is written (CIO §3 observed → observed). */
export function attribute(i: AttributeInput): Attribution | null {
  const status = i.pipeline.status
  if (!FINISHED.has(status)) return null
  const failed = failedJobs(i.jobs)
  const ev = (rule: string, extra: Partial<CiEvidence> = {}): CiEvidence => ({
    failedJobs: failed.slice(0, MAX_JOBS),
    rule,
    ...extra,
  })

  if (status === 'success') {
    return i.reruns > 0
      ? { cause: 'transient', evidence: ev('R3') }
      : { cause: 'green', evidence: ev('R1') }
  }
  if (status !== 'failed') return { cause: 'unclear', evidence: ev(`R7:${status}`) }
  if (failed.length === 0) return { cause: 'unclear', evidence: ev('R7:no-failed-job') }

  if (failed.every((j) => RERUNNABLE_REASONS.has(j.failureReason))) {
    if (i.reruns < i.maxReruns) return { cause: 'retry', evidence: ev('R2') }
  }
  if (failed.every((j) => INFRA_REASONS.has(j.failureReason)))
    return { cause: 'infra', evidence: ev('R4') }
  if (i.baselineFailed && failed.every((j) => i.baselineFailed!.has(j.name))) {
    return { cause: 'target-red', evidence: ev('R5', { targetRedJobs: failed.map((j) => j.name) }) }
  }
  if (failed.every((j) => j.failureReason === 'script_failure' && i.testStages.includes(j.stage))) {
    return { cause: 'code', evidence: ev('R6') }
  }
  return { cause: 'unclear', evidence: ev('R7') }
}

/** `refs/merge-requests/<iid>/head` (or /merge, /train) → iid. */
export function mrIidOfRef(ref: string): number | undefined {
  const m = /^refs\/merge-requests\/(\d+)\//.exec(ref)
  return m ? Number(m[1]) : undefined
}
