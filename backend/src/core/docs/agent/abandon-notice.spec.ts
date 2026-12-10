import { InMemoryAbandonNotices } from './abandon-notice'

const AT = 1_770_000_000_000

const notice = (run: string, username: string) => ({
  run,
  username,
  wiki: 'general-wiki',
  reason: 'draft-unauthorized' as const,
  userPrompt: 'document the deploy step',
  chain: 'chain-1',
  draft: 'draft-1',
})

describe('InMemoryAbandonNotices', () => {
  it('hands the notice back to the person it names', async () => {
    const notices = new InMemoryAbandonNotices({ now: () => AT })
    await notices.notify(notice('run-1', 'malte'))

    expect(await notices.inboxOf('malte')).toEqual([
      { ...notice('run-1', 'malte'), at: new Date(AT).toISOString() },
    ])
  })

  it('keeps one person out of another person inbox', async () => {
    const notices = new InMemoryAbandonNotices({ now: () => AT })
    await notices.notify(notice('run-1', 'malte'))

    expect(await notices.inboxOf('someone-else')).toEqual([])
  })

  it('answers an empty inbox rather than refusing one', async () => {
    expect(await new InMemoryAbandonNotices().inboxOf('nobody')).toEqual([])
  })

  it('reports one run once, so a retried sweep replaces its own notice', async () => {
    const notices = new InMemoryAbandonNotices({ now: () => AT })
    await notices.notify(notice('run-1', 'malte'))
    await notices.notify({ ...notice('run-1', 'malte'), reason: 'question-unanswered' })

    const inbox = await notices.inboxOf('malte')
    expect(inbox).toHaveLength(1)
    expect(inbox[0].reason).toBe('question-unanswered')
  })

  it('answers copies, so one reader cannot edit what the next one sees', async () => {
    const notices = new InMemoryAbandonNotices({ now: () => AT })
    await notices.notify(notice('run-1', 'malte'))

    const mine = await notices.inboxOf('malte')
    mine[0].userPrompt = 'something else'

    expect((await notices.inboxOf('malte'))[0].userPrompt).toBe('document the deploy step')
  })

  // WP-40.10: this producer also publishes through the unified notification centre, alongside its
  // own inbox above — `inboxOf` still serves `GET /docs-agent/notices`, unaffected.
  describe('publishing through the notification centre', () => {
    it('publishes one docs.draft.abandoned event, keyed by the run', async () => {
      const publish = jest.fn().mockResolvedValue(undefined)
      const notices = new InMemoryAbandonNotices({ now: () => AT, notifications: { publish } })

      await notices.notify(notice('run-1', 'malte'))

      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'docs.draft.abandoned',
          dedupeKey: 'docs.draft.abandoned:run-1',
          // SCHEME-QUALIFIED. A bare username is not a principal anywhere in this repository:
          // `workflow/approval/principal.ts` says a schemeless value never matches, and the
          // notification centre's audience resolver follows it — so `malte` reached nobody, and
          // did so silently.
          audience: { kind: 'principal', principal: 'user:malte' },
        }),
      )
    })

    it('still records the notice in this inbox even when publishing rejects', async () => {
      const publish = jest.fn().mockRejectedValue(new Error('database unavailable'))
      const notices = new InMemoryAbandonNotices({ now: () => AT, notifications: { publish } })

      await notices.notify(notice('run-1', 'malte'))

      expect(await notices.inboxOf('malte')).toEqual([
        { ...notice('run-1', 'malte'), at: new Date(AT).toISOString() },
      ])
    })

    it('does nothing extra when no notification port is configured', async () => {
      const notices = new InMemoryAbandonNotices({ now: () => AT })
      await expect(notices.notify(notice('run-1', 'malte'))).resolves.toBeDefined()
    })
  })
})
