import { describe, expect, it } from 'vitest'
import { MockMrService } from './mockProvider'

describe('MockMrService', () => {
  it('lists summaries (configured envelope) and supports filtering through the contract', async () => {
    const svc = new MockMrService()
    const all = await svc.list()
    expect(all.configured).toBe(true)
    expect(all.items.length).toBeGreaterThan(0)

    const awaiting = await svc.list({ aiReview: 'none', state: 'open' })
    expect(awaiting.items.map((m) => m.iid).sort()).toEqual(['12', '57'])
  })

  it('never presents a sensitive MR as ai-auto', async () => {
    const all = await new MockMrService().list()
    expect(all.items.filter((m) => m.sensitive && m.aiReview === 'ai-auto')).toHaveLength(0)
  })

  it('returns full detail including the AI review comment for a reviewed MR', async () => {
    const svc = new MockMrService()
    const mr = await svc.get('example/billing', '42')
    expect(mr.changedFiles).toHaveLength(2)
    const ai = mr.comments.find((c) => c.source === 'ai-review')
    expect(ai?.escalated).toBe(true)
  })

  it('appends a human comment via the bounded write path', async () => {
    const svc = new MockMrService()
    const before = (await svc.get('example/jobs', '57')).comments.length
    const after = await svc.comment({
      project: 'example/jobs',
      iid: '57',
      author: 'becker',
      body: 'LGTM, merging after CI.',
    })
    expect(after.comments).toHaveLength(before + 1)
    expect(after.comments.at(-1)).toMatchObject({ source: 'user', author: 'becker' })
  })

  it('rejects an unknown MR', async () => {
    const svc = new MockMrService()
    await expect(svc.get('nope', '999')).rejects.toThrow(/not found/i)
  })
})
