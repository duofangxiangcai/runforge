// The **mock provider** (DESIGN-0004 §mock | real seam) — the demo default. An in-session realization
// of `MrService` mirroring what the federated GitLab connector returns: a canonical mix for the MR
// page + KPI #4 — an MR already AI-reviewed, one open + awaiting review (the gap), one sensitive change
// (escalated, never ai-auto), one merged human MR, one with a failing pipeline. `comment()` appends a
// human note. No network; this is the same data shape the real connector yields, so the page never
// branches on the source.

import type {
  CommentInput,
  MrChangedFile,
  MrComment,
  MrDetail,
  MrFilters,
  MrListResult,
  MrService,
  MrSummary,
} from './contract'
import { filterMrs } from './filters'

const SEED_AT = '2026-06-08T08:00:00Z'

function changed(path: string, additions: number, deletions: number): MrChangedFile {
  return { path, additions, deletions }
}

function seed(): MrDetail[] {
  return [
    {
      iid: '42',
      project: 'example/billing',
      title: 'feat(billing): SEPA mandate export',
      author: 'wang',
      state: 'open',
      ci: 'passed',
      aiReview: 'ai-review-done',
      sensitive: true, // touches billing/SEPA — sensitive, so never ai-auto
      webUrl: 'https://gitlab.example.com/example/billing/-/merge_requests/42',
      description: 'Adds SEPA mandate export to the nightly billing run (REQ-0042).',
      sourceBranch: 'feat/sepa-export',
      targetBranch: 'develop',
      changedFiles: [
        changed('src/billing/export.ts', 84, 2),
        changed('src/billing/export.spec.ts', 60, 0),
      ],
      comments: [
        {
          author: 'mr-reviewer',
          source: 'ai-review',
          escalated: true,
          at: '2026-06-08T07:10:00Z',
          body:
            'AI review of !42 "SEPA mandate export": 2 file(s) reviewed.\n' +
            '- `src/billing/export.ts`: +84 / -2 lines — reviewed, no blocking issue found.\n' +
            '- `src/billing/export.spec.ts`: Test file — confirm the new behaviour is asserted.\n\n' +
            '**Risks:**\n- _payment_: Touches payment — sensitive change, human review required.\n\n' +
            '⚠️ Escalated — human review required.',
        },
        {
          author: 'becker',
          source: 'user',
          at: '2026-06-08T07:40:00Z',
          body: 'Thanks — reviewing the export edge cases before approving.',
        },
      ],
    },
    {
      iid: '57',
      project: 'example/jobs',
      title: 'fix(jobs): retry backoff for nightly run',
      author: 'becker',
      state: 'open',
      ci: 'passed',
      aiReview: 'none', // open, no review yet → the KPI-#4 gap
      sensitive: false,
      webUrl: 'https://gitlab.example.com/example/jobs/-/merge_requests/57',
      description: 'Replaces the fixed 1s retry delay with exponential backoff.',
      sourceBranch: 'fix/retry-backoff',
      targetBranch: 'develop',
      changedFiles: [changed('src/jobs/retry.ts', 12, 4), changed('src/jobs/retry.spec.ts', 22, 0)],
      comments: [],
    },
    {
      iid: '12',
      project: 'example/auth',
      title: 'feat(auth): rotate session tokens',
      author: 'wang',
      state: 'open',
      ci: 'running',
      aiReview: 'none', // sensitive (auth): when reviewed it escalates, never ai-auto
      sensitive: true,
      webUrl: 'https://gitlab.example.com/example/auth/-/merge_requests/12',
      description: 'Rotates session tokens on privilege change.',
      sourceBranch: 'feat/token-rotation',
      targetBranch: 'develop',
      changedFiles: [changed('src/auth/session.ts', 31, 9)],
      comments: [],
    },
    {
      iid: '63',
      project: 'example/web',
      title: 'fix(web): table sort regression',
      author: 'becker',
      state: 'open',
      ci: 'failed',
      aiReview: 'human',
      sensitive: false,
      webUrl: 'https://gitlab.example.com/example/web/-/merge_requests/63',
      description: 'Fixes ascending/descending toggle on the MR table.',
      sourceBranch: 'fix/table-sort',
      targetBranch: 'develop',
      changedFiles: [changed('src/web/MrTable.vue', 8, 6)],
      comments: [
        {
          author: 'wang',
          source: 'user',
          at: '2026-06-07T15:00:00Z',
          body: 'Pipeline is red — failing test attached.',
        },
      ],
    },
    {
      iid: '19',
      project: 'example/jobs',
      title: 'spec(jobs): nightly retry policy',
      author: 'becker',
      state: 'merged',
      ci: 'passed',
      aiReview: 'human',
      sensitive: false,
      webUrl: 'https://gitlab.example.com/example/jobs/-/merge_requests/19',
      description: 'Documents the nightly retry policy.',
      sourceBranch: 'spec/retry-policy',
      targetBranch: 'develop',
      changedFiles: [changed('docs/retry-policy.md', 40, 0)],
      comments: [],
    },
  ]
}

export class MockMrService implements MrService {
  private readonly mrs: MrDetail[] = seed()
  private clock = 0

  private stamp(): string {
    this.clock += 1
    return `${SEED_AT}#${this.clock}`
  }

  private find(project: string, iid: string): MrDetail {
    const mr = this.mrs.find((m) => m.project === project && m.iid === iid)
    if (!mr) {
      throw new Error(`MR not found: ${project}!${iid}`)
    }
    return mr
  }

  async list(filters?: MrFilters): Promise<MrListResult> {
    return { configured: true, items: filterMrs(this.mrs.map(summary), filters) }
  }

  async get(project: string, iid: string): Promise<MrDetail> {
    return clone(this.find(project, iid))
  }

  async comment(input: CommentInput): Promise<MrDetail> {
    const mr = this.find(input.project, input.iid)
    const note: MrComment = {
      author: input.author,
      source: 'user',
      body: input.body,
      at: this.stamp(),
    }
    mr.comments = [...mr.comments, note]
    return clone(mr)
  }
}

function summary(mr: MrDetail): MrSummary {
  const { iid, project, title, author, state, ci, aiReview, sensitive, webUrl } = mr
  return { iid, project, title, author, state, ci, aiReview, sensitive, webUrl }
}

function clone(mr: MrDetail): MrDetail {
  return {
    ...mr,
    changedFiles: mr.changedFiles.map((f) => ({ ...f })),
    comments: mr.comments.map((c) => ({ ...c })),
  }
}
