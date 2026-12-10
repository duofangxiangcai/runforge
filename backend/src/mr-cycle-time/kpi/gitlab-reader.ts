import type { Team } from './kpi-bundle'

// The raw, read-only GitLab v17 pull (DESIGN-0018 §KPI collector) — the data the collector reads
// **once per source** before computing the 13 KPIs per author → team → org. This is the `mock|real`
// seam: the demo binds `MockGitLabReader` (an offline fixture, no network); a real deployment binds a
// `read_api`+`read_repository` PAT client behind the same `GitLabReader` contract. The collector is
// **never** a writer (ADR-0005/0008).

// One developer in the roster (anonymised — never a real employee, per the design's privacy note).
export interface RosterDev {
  id: string
  alias: string
  team: Team
}

// A commit's AI-Contribution trailer, as read from the message. `undefined` = no trailer at all (the
// gap KPI #2 measures); `ai-reviewed`/`ai-auto` count toward the AI-contribution rate (KPI #1).
export type CommitTrailer = 'human' | 'ai-reviewed' | 'ai-auto'

export interface RawCommit {
  project: string
  authorId: string
  trailer?: CommitTrailer
}

export interface RawMr {
  project: string
  authorId: string
  state: 'opened' | 'merged' | 'closed'
  hasAiReview: boolean
  relay: boolean // a DE↔CN relay MR (KPI #8 cycle-time scope)
  createdAt: string
  mergedAt?: string
  // first-commit-on-branch → merge lead time proxy for KPI #11 (days); only on merged MRs.
  leadDays?: number
}

export interface RawPipeline {
  project: string
  status: 'success' | 'failed' // finished pipelines only
  // coverage as covered/total lines so org/team coverage rolls up exactly (KPI #3), not avg-of-avgs.
  coveredLines?: number
  totalLines?: number
}

// Per-author "diff coverage" (KPI #13): the covered/total of the lines an author introduced, as the CI
// `diff-cover` job reports per merge request and attributes to its author. Author-dimensioned (carries
// `authorId`) so per-author → team → org coverage rolls up exactly from covered/total — unlike the
// project-scoped pipeline coverage (KPI #3), which cannot be attributed to a person.
export interface RawCoverageContrib {
  project: string
  authorId: string
  coveredLines: number
  totalLines: number
}

// The whole read — what the collector pulls for one KW window.
export interface GitLabRaw {
  group: string
  projects: string[]
  kw: number
  window: { start: string; end: string }
  asOf: string
  roster: RosterDev[]
  commits: RawCommit[]
  mergeRequests: RawMr[]
  pipelines: RawPipeline[]
  coverage: RawCoverageContrib[] // per-author diff coverage (KPI #13)
  // counts pulled once at org scope
  kbDocs: number
  kbDocsFresh: number
  prompts: number // REQ-0023 prompt table (DB, not GitLab) — read alongside, still read-only
  runbooks: number
  explainCalls: number // #7 proxy: handoff/thread volume per week
}

export interface GitLabReader {
  // Resolves with the complete read for the window, or rejects (auth, network, a partial read). Never
  // resolves with a partial read: the collector computes every KPI from it as if it were whole, and a
  // rejected collection keeps the previous bundle.
  read(): Promise<GitLabRaw>
}

// ---- Mock fixture (the demo data path; deterministic, offline) ---------------------------------

const ROSTER: RosterDev[] = [
  { id: 'dev-7c1', alias: 'L. Wang', team: 'CN' },
  { id: 'dev-3a9', alias: 'Y. Chen', team: 'CN' },
  { id: 'dev-b22', alias: 'M. Becker', team: 'DE' },
  { id: 'dev-e08', alias: 'S. Vogt', team: 'DE' },
]

// Build a deterministic commit list per developer: (aiCount ai-tagged, taggedCount with any trailer,
// total). ai-tagged ⊂ tagged ⊂ total.
function commitsFor(authorId: string, project: string, ai: number, tagged: number, total: number) {
  if (ai < 0 || tagged < ai || total < tagged) {
    throw new Error(`commitsFor: expected 0 <= ai(${ai}) <= tagged(${tagged}) <= total(${total})`)
  }
  const out: RawCommit[] = []
  for (let i = 0; i < total; i++) {
    let trailer: CommitTrailer | undefined
    if (i < ai) trailer = i % 2 === 0 ? 'ai-auto' : 'ai-reviewed'
    else if (i < tagged) trailer = 'human'
    out.push({ project, authorId, trailer })
  }
  return out
}

export class MockGitLabReader implements GitLabReader {
  async read(): Promise<GitLabRaw> {
    const asOf = '2026-06-05T06:00:00Z'
    const p1 = 'workbench-demo/cad-new'
    const p2 = 'workbench-demo/vue-ui'
    const commits: RawCommit[] = [
      // dev-7c1 (CN) — low AI ratio, fully tagged → RED ampel basis
      ...commitsFor('dev-7c1', p1, 9, 50, 50),
      // dev-3a9 (CN) — mid AI ratio
      ...commitsFor('dev-3a9', p1, 22, 48, 50),
      // dev-b22 (DE) — high AI ratio, fully tagged → GREEN ampel basis
      ...commitsFor('dev-b22', p2, 38, 50, 50),
      // dev-e08 (DE) — strong
      ...commitsFor('dev-e08', p2, 31, 49, 50),
    ]
    const mergeRequests: RawMr[] = [
      {
        project: p1,
        authorId: 'dev-7c1',
        state: 'opened',
        hasAiReview: false,
        relay: true,
        createdAt: '2026-05-26T09:00:00Z',
        mergedAt: undefined,
      },
      {
        project: p1,
        authorId: 'dev-3a9',
        state: 'opened',
        hasAiReview: true,
        relay: false,
        createdAt: '2026-05-27T09:00:00Z',
      },
      {
        project: p2,
        authorId: 'dev-b22',
        state: 'merged',
        hasAiReview: true,
        relay: true,
        createdAt: '2026-05-25T08:00:00Z',
        mergedAt: '2026-05-27T08:00:00Z',
        leadDays: 2,
      },
      {
        project: p2,
        authorId: 'dev-e08',
        state: 'merged',
        hasAiReview: true,
        relay: false,
        createdAt: '2026-05-25T08:00:00Z',
        mergedAt: '2026-05-26T20:00:00Z',
        leadDays: 1.5,
      },
      // Opened before the window and merged at its start. The read includes every MR merged in the
      // window, whenever it was opened: the cycle and lead time of an MR merged this week are this
      // week's figures (KPI #8, #11), and cutting on `createdAt` would drop the slowest MRs.
      {
        project: p1,
        authorId: 'dev-7c1',
        state: 'merged',
        hasAiReview: false,
        relay: true,
        createdAt: '2026-05-20T08:00:00Z',
        mergedAt: '2026-05-25T08:00:00Z',
        leadDays: 5,
      },
    ]
    const pipelines: RawPipeline[] = [
      { project: p1, status: 'success', coveredLines: 630, totalLines: 1000 },
      { project: p1, status: 'failed' },
      { project: p2, status: 'success', coveredLines: 760, totalLines: 1000 },
      { project: p2, status: 'success', coveredLines: 800, totalLines: 1000 },
    ]
    // Per-author diff coverage (covered/total of each author's changed lines). Rolls up exactly:
    // CN = (126+140)/400 = 66.5%, DE = (160+152)/400 = 78%, org = 578/800 = 72.3%.
    const coverage: RawCoverageContrib[] = [
      { project: p1, authorId: 'dev-7c1', coveredLines: 126, totalLines: 200 }, // 63%
      { project: p1, authorId: 'dev-3a9', coveredLines: 140, totalLines: 200 }, // 70%
      { project: p2, authorId: 'dev-b22', coveredLines: 160, totalLines: 200 }, // 80%
      { project: p2, authorId: 'dev-e08', coveredLines: 152, totalLines: 200 }, // 76%
    ]
    return {
      group: 'example',
      projects: [p1, p2],
      kw: 4,
      window: { start: '2026-05-25T00:00:00Z', end: '2026-06-01T00:00:00Z' },
      asOf,
      // Copies: a consumer that sorts or annotates the roster must not change the next read.
      roster: ROSTER.map((dev) => ({ ...dev })),
      commits,
      mergeRequests,
      pipelines,
      coverage,
      kbDocs: 34,
      kbDocsFresh: 29,
      prompts: 18,
      runbooks: 7,
      explainCalls: 9,
    }
  }
}
