import { describe, expect, it } from 'vitest'
import { ENV_INVESTIGATOR } from './contract'
import { MockAdvisorService } from './mockProvider'

describe('MockAdvisorService', () => {
  it('walks a run queued -> running -> succeeded over state reads, and records decisions', async () => {
    const mock = new MockAdvisorService()
    const subject = 'ticket:HD-1'
    expect((await mock.state(subject)).run).toBeNull()

    const { runId } = await mock.start(subject)
    expect((await mock.start(subject)).runId).toBe(runId)
    expect((await mock.state(subject)).run?.status).toBe('running')
    const done = (await mock.state(subject)).run!
    expect(done.status).toBe('succeeded')
    expect(done.suggestions.length).toBeGreaterThan(0)

    const row = done.suggestions[0]!
    expect((await mock.decide(row.id, 'rejected', 'wrong step')).decision).toBe('rejected')
    expect((await mock.state(subject)).run?.suggestions[0]?.reason).toBe('wrong step')
  })

  it('finishes an env run on a doctype the workbench actually reads', async () => {
    const mock = new MockAdvisorService(ENV_INVESTIGATOR)
    await mock.start('env:me')
    let run = (await mock.state('env:me')).run
    while (run && run.status !== 'succeeded') run = (await mock.state('env:me')).run
    const text = JSON.stringify(run)
    expect(text).toContain('HD Ticket')
    expect(text).not.toContain('Customer')
  })
})
