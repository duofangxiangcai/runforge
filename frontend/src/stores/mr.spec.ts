import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { MrDetail } from '@/mr/contract'

const service = {
  list: vi.fn(),
  get: vi.fn<(project: string, iid: string) => Promise<MrDetail>>(),
  comment: vi.fn<() => Promise<MrDetail>>(),
}
vi.mock('@/mr/provider', () => ({ createMrService: () => service }))

import { useMrStore } from './mr'

function detail(project: string, iid: string, comments = 0): MrDetail {
  return {
    iid,
    project,
    title: `${project}!${iid}`,
    author: 'alice',
    state: 'open',
    ci: 'passed',
    aiReview: 'none',
    sensitive: false,
    webUrl: `https://gitlab.example/${project}/-/merge_requests/${iid}`,
    description: '',
    sourceBranch: 'feature/x',
    targetBranch: 'develop',
    changedFiles: [],
    comments: Array.from({ length: comments }, () => ({
      author: 'alice',
      source: 'user' as const,
      body: 'note',
      at: '2026-10-23T10:00:00.000Z',
    })),
  }
}

describe('mr store: comment', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    service.get.mockReset()
    service.comment.mockReset()
  })

  it('shows the commented MR with its new comment', async () => {
    const store = useMrStore()
    service.get.mockResolvedValue(detail('example/a', '1'))
    await store.select('example/a', '1')
    service.comment.mockResolvedValue(detail('example/a', '1', 1))
    await store.comment({ project: 'example/a', iid: '1', author: 'alice', body: 'note' })
    expect(store.detail?.comments).toHaveLength(1)
  })

  // The user picked another MR while the comment was posting: its answer is about the old one.
  it('does not put the commented MR over one selected meanwhile', async () => {
    const store = useMrStore()
    service.get.mockResolvedValueOnce(detail('example/a', '1'))
    await store.select('example/a', '1')
    let answer: (d: MrDetail) => void = () => {}
    service.comment.mockImplementationOnce(() => new Promise((r) => (answer = r)))
    const posting = store.comment({ project: 'example/a', iid: '1', author: 'alice', body: 'note' })
    service.get.mockResolvedValueOnce(detail('example/b', '2'))
    await store.select('example/b', '2')
    answer(detail('example/a', '1', 1))
    await posting
    expect(store.detail?.project).toBe('example/b')
    expect(store.detail?.iid).toBe('2')
  })

  it('does not reopen a pane closed while the comment was posting', async () => {
    const store = useMrStore()
    service.get.mockResolvedValueOnce(detail('example/a', '1'))
    await store.select('example/a', '1')
    let answer: (d: MrDetail) => void = () => {}
    service.comment.mockImplementationOnce(() => new Promise((r) => (answer = r)))
    const posting = store.comment({ project: 'example/a', iid: '1', author: 'alice', body: 'note' })
    store.clearSelection()
    answer(detail('example/a', '1', 1))
    await posting
    expect(store.detail).toBeNull()
  })
})
