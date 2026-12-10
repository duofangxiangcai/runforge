import { NotificationDrainService } from './notification-drain.service'
import { CHANNEL_DELIVERY_SUBSCRIBER_ID } from './notification.model'

const NOW = '2026-09-20T10:00:00.000Z'

// Real account shapes. `users` rows carry no username: `user:wang` has to resolve through the
// account-email convention, and a fixture whose display name equals the principal value (the old
// `{ name: 'Alice' }` against `user:Alice`) cannot tell a correct resolver from a wrong one.
const WANG = { id: 1, name: 'L. Wang', email: 'wang@de.example.com', role: 'CN Developer' }
const BECKER = { id: 2, name: 'M. Becker', email: 'becker@de.example.com', role: 'CN Developer' }
const OSTMANN = { id: 3, name: 'A. Ostmann', email: 'admin@de.example.com', role: 'CN Developer' }

const overdue = {
  id: 'n-1',
  kind: 'approval.overdue' as const,
  dedupeKey: 'approval.overdue:v-9',
  audience: { kind: 'principal' as const, principal: 'user:wang' },
  subject: { title: 'Approval overdue', summary: 'v-9 passed its deadline' },
  link: '/manual-tasks?id=v-9',
  channels: null as string[] | null,
}

const abandoned = {
  ...overdue,
  id: 'n-2',
  kind: 'docs.draft.abandoned' as const,
  dedupeKey: 'docs.draft.abandoned:r-1',
}

// Everyone, so the Teams channel has three recipients behind it — the case that used to post three
// identical cards into one conversation.
const announcement = {
  ...overdue,
  id: 'n-3',
  kind: 'announcement.broadcast' as const,
  dedupeKey: 'announcement.broadcast:a-1',
  audience: { kind: 'everyone' as const },
}

function harness(overrides: Record<string, Record<string, unknown>> = {}) {
  const repo = {
    claimDue: jest.fn().mockResolvedValue([overdue]),
    listDeliveries: jest.fn().mockResolvedValue([]),
    createDelivery: jest.fn().mockResolvedValue(undefined),
    recordDelivered: jest.fn().mockResolvedValue(undefined),
    recordSkipped: jest.fn().mockResolvedValue(undefined),
    recordFailure: jest.fn().mockResolvedValue(undefined),
    appendExecutionDetail: jest.fn().mockResolvedValue(undefined),
    pruneDeliveries: jest.fn().mockResolvedValue(0),
    pruneSettled: jest.fn().mockResolvedValue(0),
    markExpanded: jest.fn().mockResolvedValue(undefined),
    ...(overrides.repo ?? {}),
  }
  const messages = { create: jest.fn().mockResolvedValue(undefined), ...(overrides.messages ?? {}) }
  const teams = {
    isConfigured: jest.fn().mockReturnValue(true),
    send: jest.fn().mockResolvedValue(undefined),
    ...(overrides.teams ?? {}),
  }
  const preferences = {
    levelsFor: jest.fn().mockResolvedValue({}),
    ...(overrides.preferences ?? {}),
  }
  const users = {
    findAll: jest.fn().mockResolvedValue((overrides.users?.rows as unknown[]) ?? [WANG]),
  }
  const audit = { append: jest.fn() }
  const lock = {
    tryAcquire: jest.fn().mockResolvedValue(true),
    release: jest.fn().mockResolvedValue(undefined),
  }
  const service = new NotificationDrainService(
    repo as never,
    messages as never,
    teams as never,
    preferences as never,
    users as never,
    audit as never,
    lock as never,
  )
  return { service, repo, messages, teams, preferences, audit, lock }
}

describe('NotificationDrainService', () => {
  it('creates the inbox item and posts to Teams', async () => {
    const { service, messages, teams } = harness()

    const result = await service.drain(NOW)

    expect(messages.create).toHaveBeenCalledTimes(1)
    expect(teams.send).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ delivered: 2, skipped: 0, failed: 0 })
  })

  it('resolves user:<username> against the account, not the display name', async () => {
    // `users.id` 1 is `username: 'wang'` / `name: 'L. Wang'`. Before the principal scheme was
    // honoured, `user:wang` matched nobody and approval.overdue notified nobody, silently.
    const { service, repo, messages } = harness()

    await service.drain(NOW)

    expect(repo.createDelivery).toHaveBeenCalledWith('n-1', '1', 'inbox')
    expect(messages.create).toHaveBeenCalledWith({ notificationId: 'n-1', subscriberId: '1' })
  })

  it('resolves role:<value> to every holder of the role', async () => {
    const { service, messages } = harness({
      repo: {
        claimDue: jest
          .fn()
          .mockResolvedValue([
            { ...abandoned, audience: { kind: 'principal', principal: 'role:CN Developer' } },
          ]),
      },
      users: { rows: [WANG, BECKER, { ...OSTMANN, role: 'Admin' }] },
    })

    await service.drain(NOW)

    expect(messages.create).toHaveBeenCalledTimes(2)
    expect(messages.create).toHaveBeenCalledWith({ notificationId: 'n-2', subscriberId: '1' })
    expect(messages.create).toHaveBeenCalledWith({ notificationId: 'n-2', subscriberId: '2' })
  })

  it('leaves a trace when the audience resolves to nobody', async () => {
    // Zero recipients writes no delivery row, no inbox item and no audit row. Without an execution
    // detail it is indistinguishable from a notification that was never published — which is what
    // hid the principal defect for the whole branch.
    const { service, repo, messages, teams } = harness({
      repo: {
        claimDue: jest
          .fn()
          .mockResolvedValue([{ ...overdue, audience: { kind: 'principal', principal: 'wang' } }]),
      },
    })

    const result = await service.drain(NOW)

    expect(messages.create).not.toHaveBeenCalled()
    expect(teams.send).not.toHaveBeenCalled()
    expect(repo.appendExecutionDetail).toHaveBeenCalledWith(
      expect.objectContaining({
        notificationId: 'n-1',
        subscriberId: CHANNEL_DELIVERY_SUBSCRIBER_ID,
        status: 'warning',
        detail: expect.stringContaining('wang'),
      }),
    )
    expect(repo.appendExecutionDetail.mock.calls[0][0].detail).toContain('no recipients')
    expect(result).toMatchObject({ delivered: 0, skipped: 0, failed: 0 })
  })

  it('posts ONE Teams card however large the audience is', async () => {
    // Teams is a channel, not a mailbox: one shared webhook. Three recipients used to mean three
    // identical Adaptive Cards in the same conversation.
    const { service, repo, messages, teams } = harness({
      repo: { claimDue: jest.fn().mockResolvedValue([announcement]) },
      users: { rows: [WANG, BECKER, OSTMANN] },
    })

    const result = await service.drain(NOW)

    expect(messages.create).toHaveBeenCalledTimes(3)
    expect(teams.send).toHaveBeenCalledTimes(1)
    expect(repo.createDelivery).toHaveBeenCalledWith('n-3', '1', 'inbox')
    expect(repo.createDelivery).toHaveBeenCalledWith('n-3', '2', 'inbox')
    expect(repo.createDelivery).toHaveBeenCalledWith('n-3', '3', 'inbox')
    // One channel-scoped row, under the sentinel id, so the table's unique key is what enforces
    // "at most one card" rather than a check at send time.
    const teamsDeliveries = repo.createDelivery.mock.calls.filter((call) => call[2] === 'teams')
    expect(teamsDeliveries).toEqual([['n-3', CHANNEL_DELIVERY_SUBSCRIBER_ID, 'teams']])
    expect(result).toMatchObject({ delivered: 4, skipped: 0, failed: 0 })
  })

  it('does not post to the channel when every recipient has muted it', async () => {
    const { service, repo, teams } = harness({
      repo: { claimDue: jest.fn().mockResolvedValue([announcement]) },
      users: { rows: [WANG, BECKER] },
      preferences: {
        levelsFor: jest.fn().mockResolvedValue({
          subscriberGlobal: {
            all: { enabled: true, readOnly: false },
            channels: { teams: { enabled: false } },
          },
        }),
      },
    })

    await service.drain(NOW)

    expect(teams.send).not.toHaveBeenCalled()
    expect(repo.recordSkipped).toHaveBeenCalledWith(
      'n-3',
      CHANNEL_DELIVERY_SUBSCRIBER_ID,
      'teams',
      'preference',
    )
  })

  it('still posts to the channel when only one recipient wants it', async () => {
    const { service, teams } = harness({
      repo: { claimDue: jest.fn().mockResolvedValue([announcement]) },
      users: { rows: [WANG, BECKER] },
      preferences: {
        levelsFor: jest
          .fn()
          .mockResolvedValueOnce({
            subscriberGlobal: {
              all: { enabled: true, readOnly: false },
              channels: { teams: { enabled: false } },
            },
          })
          .mockResolvedValueOnce({}),
      },
    })

    await service.drain(NOW)

    expect(teams.send).toHaveBeenCalledTimes(1)
  })

  it('re-attempts only the deliveries that are still pending', async () => {
    // claimDue returns a notification when ANY delivery is due, so a failed Teams post used to drag
    // every already-`sent` recipient through the whole expansion again on each of the six retry
    // passes. The inbox insert hides it; teams.send does not.
    const { service, repo, messages, teams } = harness({
      repo: {
        listDeliveries: jest.fn().mockResolvedValue([
          { subscriberId: '1', channel: 'inbox', status: 'sent', nextAttemptAt: null },
          {
            subscriberId: CHANNEL_DELIVERY_SUBSCRIBER_ID,
            channel: 'teams',
            status: 'pending',
            nextAttemptAt: null,
          },
        ]),
      },
    })

    const result = await service.drain(NOW)

    expect(messages.create).not.toHaveBeenCalled()
    expect(repo.createDelivery).not.toHaveBeenCalledWith('n-1', '1', 'inbox')
    expect(teams.send).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ delivered: 1, skipped: 0, failed: 0 })
  })

  it('leaves a pending delivery alone until its own backoff has expired', async () => {
    // `claimDue` brings the NOTIFICATION into the pass as soon as ANY ONE of its deliveries is due.
    // Without a per-delivery predicate here, the due one drags its backed-off siblings in with it
    // and retries them ahead of schedule -- so a channel on its third failed attempt is retried on
    // the second attempt's interval, and the six attempts that are meant to cover two and a half
    // hours are spent in a fraction of that.
    const { service, repo, messages, teams } = harness({
      repo: {
        listDeliveries: jest.fn().mockResolvedValue([
          {
            subscriberId: '1',
            channel: 'inbox',
            status: 'pending',
            nextAttemptAt: '2026-09-20T10:05:00.000Z',
          },
          {
            subscriberId: CHANNEL_DELIVERY_SUBSCRIBER_ID,
            channel: 'teams',
            status: 'pending',
            nextAttemptAt: null,
          },
        ]),
      },
    })

    const result = await service.drain(NOW)

    expect(messages.create).not.toHaveBeenCalled()
    expect(repo.createDelivery).not.toHaveBeenCalledWith('n-1', '1', 'inbox')
    expect(teams.send).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ delivered: 1, skipped: 0, failed: 0 })
  })

  it('abandons a pending delivery whose audience has since emptied, and says so once', async () => {
    // The audience can empty out AFTER a delivery exists -- a role unassigned, an account archived.
    // The pending row then keeps matching claimDue on every tick forever, holding one of the pass's
    // slots and re-recording the same "resolved to no recipients" warning each time. Terminated as
    // `skipped`, because somebody changing who holds a role is not an outage.
    const { service, repo, teams } = harness({
      repo: {
        claimDue: jest
          .fn()
          .mockResolvedValue([{ ...overdue, audience: { kind: 'role', role: 'Nobody' } }]),
        listDeliveries: jest.fn().mockResolvedValue([
          { subscriberId: '1', channel: 'inbox', status: 'sent', nextAttemptAt: null },
          {
            subscriberId: CHANNEL_DELIVERY_SUBSCRIBER_ID,
            channel: 'teams',
            status: 'pending',
            nextAttemptAt: null,
          },
        ]),
      },
    })

    const result = await service.drain(NOW)

    expect(teams.send).not.toHaveBeenCalled()
    expect(repo.recordSkipped).toHaveBeenCalledWith(
      'n-1',
      CHANNEL_DELIVERY_SUBSCRIBER_ID,
      'teams',
      'no-recipients',
    )
    expect(repo.recordSkipped).toHaveBeenCalledTimes(1)
    // The first-pass warning is NOT repeated: something has already been attempted for this
    // notification, so the "resolved to no recipients" line was written on the pass that found it.
    const details = repo.appendExecutionDetail.mock.calls.map((c) => c[0].detail as string)
    expect(details.some((d) => d.includes('resolved to no recipients'))).toBe(false)
    expect(details.some((d) => d.includes('no longer resolves'))).toBe(true)
    expect(result).toMatchObject({ delivered: 0, skipped: 1, failed: 0 })
  })

  it('never re-attempts a delivery that is already skipped or failed', async () => {
    const { service, messages, teams } = harness({
      repo: {
        listDeliveries: jest.fn().mockResolvedValue([
          { subscriberId: '1', channel: 'inbox', status: 'skipped', nextAttemptAt: null },
          {
            subscriberId: CHANNEL_DELIVERY_SUBSCRIBER_ID,
            channel: 'teams',
            status: 'failed',
            nextAttemptAt: null,
          },
        ]),
      },
    })

    const result = await service.drain(NOW)

    expect(messages.create).not.toHaveBeenCalled()
    expect(teams.send).not.toHaveBeenCalled()
    expect(result).toMatchObject({ delivered: 0, skipped: 0, failed: 0 })
  })

  it('records an unconfigured Teams channel as skipped, never as a failure to retry', async () => {
    // Missing configuration is not an outage. A deployment that never set up the Power Automate
    // flow would otherwise record a failure plus six retries over two and a half hours plus an
    // audit row for every approval timeout.
    const { service, repo, teams, audit } = harness({
      teams: { isConfigured: jest.fn().mockReturnValue(false) },
    })

    const result = await service.drain(NOW)

    expect(teams.send).not.toHaveBeenCalled()
    expect(repo.recordSkipped).toHaveBeenCalledWith(
      'n-1',
      CHANNEL_DELIVERY_SUBSCRIBER_ID,
      'teams',
      'not-configured',
    )
    expect(repo.recordFailure).not.toHaveBeenCalled()
    expect(audit.append).not.toHaveBeenCalled()
    expect(repo.appendExecutionDetail).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: 'teams',
        status: 'warning',
        detail: 'The Teams channel is not configured for this deployment',
      }),
    )
    expect(result).toMatchObject({ delivered: 1, skipped: 1, failed: 0 })
  })

  it('records a suppressed channel as skipped, never as failed', async () => {
    const { service, repo, messages } = harness({
      repo: { claimDue: jest.fn().mockResolvedValue([abandoned]) },
      preferences: {
        levelsFor: jest.fn().mockResolvedValue({
          subscriberWorkflow: {
            all: { enabled: true, readOnly: false },
            channels: { inbox: { enabled: false } },
          },
        }),
      },
    })

    const result = await service.drain(NOW)

    expect(repo.recordSkipped).toHaveBeenCalledWith('n-2', '1', 'inbox', 'preference')
    expect(repo.recordFailure).not.toHaveBeenCalled()
    expect(messages.create).not.toHaveBeenCalled()
    expect(result).toMatchObject({ delivered: 0, skipped: 1, failed: 0 })
    // A preference working as configured must not look like an outage.
  })

  // A per-event `channels` narrows the kind's own set, never widens it (WP-40.10 fix round 1,
  // BroadcastController's "also post to Teams" toggle). This is a DIFFERENT thing from a recipient's
  // own preference suppressing a channel: a channel the event never addressed gets no delivery row
  // at all, not even a `skipped` one -- `skipped` is reserved for "the system chose not to reach you
  // here", and this channel was never in play for this event to begin with.
  it('never addresses a channel the event narrowed away, not even as a skipped delivery', async () => {
    const { service, repo, teams } = harness({
      repo: {
        claimDue: jest.fn().mockResolvedValue([{ ...overdue, channels: ['inbox'] }]),
      },
    })

    const result = await service.drain(NOW)

    expect(teams.send).not.toHaveBeenCalled()
    expect(repo.createDelivery).not.toHaveBeenCalledWith(
      'n-1',
      CHANNEL_DELIVERY_SUBSCRIBER_ID,
      'teams',
    )
    expect(repo.recordSkipped).not.toHaveBeenCalledWith(
      'n-1',
      expect.anything(),
      'teams',
      expect.anything(),
    )
    expect(repo.createDelivery).toHaveBeenCalledWith('n-1', '1', 'inbox')
    expect(result).toMatchObject({ delivered: 1, skipped: 0, failed: 0 })
  })

  it('ignores a preference that tries to silence a read-only kind', async () => {
    const { service, messages, teams, repo } = harness({
      preferences: {
        levelsFor: jest.fn().mockResolvedValue({
          subscriberGlobal: { all: { enabled: false, readOnly: false }, channels: {} },
        }),
      },
    })

    await service.drain(NOW)

    expect(messages.create).toHaveBeenCalledTimes(1)
    expect(teams.send).toHaveBeenCalledTimes(1)
    expect(repo.recordSkipped).not.toHaveBeenCalled()
  })

  it('delivers the inbox even when Teams is unreachable', async () => {
    const { service, messages, repo } = harness({
      teams: { send: jest.fn().mockRejectedValue(new Error('flow down')) },
    })

    const result = await service.drain(NOW)

    expect(messages.create).toHaveBeenCalledTimes(1)
    expect(repo.recordDelivered).toHaveBeenCalledWith('n-1', '1', 'inbox')
    // The Teams failure is filed against the channel, not against a person: there is one card and
    // therefore one outcome, whatever the audience size.
    expect(repo.recordFailure).toHaveBeenCalledWith(
      'n-1',
      CHANNEL_DELIVERY_SUBSCRIBER_ID,
      'teams',
      NOW,
      'flow down',
    )
    expect(result).toMatchObject({ delivered: 1, failed: 1 })
  })

  it('does nothing while another replica holds the lock', async () => {
    const { service, repo, lock } = harness()
    lock.tryAcquire.mockResolvedValue(false)

    expect(await service.drain(NOW)).toEqual({ delivered: 0, skipped: 0, failed: 0 })
    expect(repo.claimDue).not.toHaveBeenCalled()
  })

  it('releases the lock even when the pass throws', async () => {
    const { service, repo, lock } = harness()
    repo.claimDue.mockRejectedValue(new Error('database gone'))

    await expect(service.drain(NOW)).rejects.toThrow('database gone')
    expect(lock.release).toHaveBeenCalledTimes(1)
  })

  it('lets one unusable notification not stall the rest of the pass', async () => {
    const { service, repo, messages } = harness()
    repo.claimDue.mockResolvedValue([
      { ...abandoned, id: 'bad', audience: null },
      { ...abandoned, id: 'good' },
    ])

    await service.drain(NOW)

    expect(messages.create).toHaveBeenCalledWith(
      expect.objectContaining({ notificationId: 'good' }),
    )
  })

  it('marks a fully-handled notification expanded exactly once', async () => {
    // Without this, claimDue's "never expanded" branch fires again once pruneDeliveries removes
    // this notification's terminal delivery rows (seven days out), and the drain re-expands it —
    // notifying every recipient again, and again every prune interval, forever.
    const { service, repo } = harness()

    await service.drain(NOW)

    expect(repo.markExpanded).toHaveBeenCalledTimes(1)
    expect(repo.markExpanded).toHaveBeenCalledWith('n-1')
  })

  it('does not mark a notification expanded when it could not be handled', async () => {
    const { service, repo } = harness()
    repo.claimDue.mockResolvedValue([{ ...abandoned, id: 'bad', audience: null }])

    await service.drain(NOW)

    expect(repo.markExpanded).not.toHaveBeenCalled()
  })
})

describe('NotificationDrainService.drainSoon', () => {
  it('drains without a sweep tick and coalesces a burst into one pass', async () => {
    jest.useFakeTimers()
    try {
      const { service, repo } = harness()
      service.drainSoon()
      service.drainSoon()
      service.drainSoon()
      await jest.runAllTimersAsync()
      expect(repo.claimDue).toHaveBeenCalledTimes(1)
    } finally {
      jest.useRealTimers()
    }
  })
})
