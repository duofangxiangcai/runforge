import { countDiff, mapCi, mapComment, mapDetail, mapState, mapSummary } from './gitlab-mr.map'

const baseMr = {
  iid: 42,
  project_id: 7,
  title: 'feat: x',
  author: { username: 'wang' },
  state: 'opened',
  draft: false,
  web_url: 'https://gl/workbench-demo/billing/-/merge_requests/42',
  description: 'desc',
  source_branch: 'feat/x',
  target_branch: 'develop',
  labels: ['ai-review-done'],
  references: { full: 'workbench-demo/billing!42' },
  head_pipeline: { status: 'success' },
}

it('maps a summary from GitLab v4 JSON', () => {
  expect(mapSummary(baseMr)).toEqual({
    iid: '42',
    project: 'workbench-demo/billing',
    title: 'feat: x',
    author: 'wang',
    state: 'open',
    ci: 'passed',
    aiReview: 'ai-review-done',
    sensitive: false,
    webUrl: 'https://gl/workbench-demo/billing/-/merge_requests/42',
  })
})

it('treats a work_in_progress-only MR as draft', () => {
  expect(mapState({ ...baseMr, draft: false, work_in_progress: true })).toBe('draft')
})

it('maps draft and pipeline + sensitive label', () => {
  expect(mapState({ ...baseMr, draft: true })).toBe('draft')
  expect(mapCi({ ...baseMr, head_pipeline: { status: 'running' } })).toBe('running')
  expect(mapCi({ ...baseMr, head_pipeline: null })).toBe('none')
  expect(mapSummary({ ...baseMr, labels: ['x'] }).aiReview).toBe('none')
  // the legacy label of MRs reviewed before the rename: still an AI review, never a human one
  expect(mapSummary({ ...baseMr, labels: ['ai-reviewed'] }).aiReview).toBe('ai-review-done')
  expect(mapSummary({ ...baseMr, labels: ['sensitive', 'ai-auto'] }).aiReview).toBe('ai-auto')
  expect(mapSummary({ ...baseMr, labels: ['sensitive'] }).sensitive).toBe(true)
})

it('flags an airebot note as escalated only when its body says so', () => {
  const at = '2026-06-08T07:10:00Z'
  expect(
    mapComment({
      body: 'Please escalate: schema change',
      author: { username: 'airebot' },
      created_at: at,
    }),
  ).toMatchObject({
    source: 'ai-review',
    escalated: true,
  })
  expect(
    mapComment({ body: 'looks good', author: { username: 'airebot' }, created_at: at }),
  ).toMatchObject({
    source: 'ai-review',
    escalated: false,
  })
  expect(
    mapComment({ body: 'please escalate', author: { username: 'becker' }, created_at: at })
      .escalated,
  ).toBeUndefined()
})

it('counts additions/deletions from a unified diff', () => {
  expect(countDiff('--- a\n+++ b\n+added\n+more\n-removed')).toEqual({ additions: 2, deletions: 1 })
})

it('maps detail with airebot review note flagged as ai-review', () => {
  const detail = mapDetail(
    baseMr,
    [{ new_path: 'src/a.ts', diff: '+one\n-two' }],
    [
      { body: 'human note', author: { username: 'becker' }, created_at: '2026-06-08T07:40:00Z' },
      { body: 'AI review', author: { username: 'airebot' }, created_at: '2026-06-08T07:10:00Z' },
    ],
  )
  expect(detail.description).toBe('desc')
  expect(detail.sourceBranch).toBe('feat/x')
  expect(detail.changedFiles).toEqual([{ path: 'src/a.ts', additions: 1, deletions: 1 }])
  expect(detail.comments.map((c) => c.source)).toEqual(['user', 'ai-review'])
})
