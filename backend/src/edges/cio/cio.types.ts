// CIO public contract (components/CIO.md §2). CIO observes CI outside the model: it never moves a
// Run, never emits a Signal, never sends back. Stations read its decision only through EXT's
// CiCauseSource (`ciCause.read`) over the view `ci_cause_current`.

export const CI_CAUSES = [
  'green',
  'retry',
  'transient',
  'infra',
  'target-red',
  'code',
  'unclear',
] as const
export type CiCause = (typeof CI_CAUSES)[number]

export interface CiFailedJob {
  id: number
  name: string
  failureReason: string
  stage: string
}

export interface CiEvidence {
  failedJobs: CiFailedJob[]
  targetRedJobs?: string[]
  rule: string // attribution rule id (CIO §4)
}

export interface CiCauseRecord {
  pipelineId: number
  project: string
  sha: string
  ref: string
  mrIid?: number
  cause: CiCause
  evidence: CiEvidence
  decidedAt: string
  reruns: number
  version: number
}

export interface CioConfig {
  tickS: number
  maxRerunsPerJob: number
  staleAfterMin: number
  testStages: string[]
  // Extra projects beside the repository registry (`project_repository`), comma list in CIO_PROJECTS.
  projects: string[]
  firstWatermarkHours: number
}

export const DEFAULT_CIO_CONFIG: CioConfig = {
  tickS: 60,
  maxRerunsPerJob: 2,
  staleAfterMin: 30,
  testStages: ['test', 'build'],
  projects: [],
  firstWatermarkHours: 24,
}

export function cioConfigFromEnv(env: Record<string, string | undefined>): CioConfig {
  const n = (k: string, d: number) => {
    const v = Number(env[k])
    return Number.isInteger(v) && v > 0 ? v : d
  }
  const list = (k: string, d: string[]) => {
    const v = (env[k] ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    return v.length ? v : d
  }
  return {
    tickS: n('CIO_TICK_S', DEFAULT_CIO_CONFIG.tickS),
    maxRerunsPerJob: n('CIO_MAX_RERUNS_PER_JOB', DEFAULT_CIO_CONFIG.maxRerunsPerJob),
    staleAfterMin: n('CIO_STALE_AFTER_MIN', DEFAULT_CIO_CONFIG.staleAfterMin),
    testStages: list('CIO_TEST_STAGES', DEFAULT_CIO_CONFIG.testStages),
    projects: list('CIO_PROJECTS', []),
    firstWatermarkHours: n('CIO_FIRST_WATERMARK_HOURS', DEFAULT_CIO_CONFIG.firstWatermarkHours),
  }
}
