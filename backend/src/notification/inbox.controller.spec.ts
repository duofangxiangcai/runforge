import { EventEmitter } from 'node:events'
import { BadRequestException, ForbiddenException, UnauthorizedException } from '@nestjs/common'
import { HTTP_CODE_METADATA } from '@nestjs/common/constants'
import { AuthService as RealAuthService, type AuthService } from '../core/governance/auth.service'
import type { Identity } from '../core/governance/identity'
import type { UsersService } from '../users/users.service'
import { InboxController } from './inbox.controller'
import type { NotificationMessageItem, NotificationMessageRepo } from './notification-message.repo'
import type { NotificationPreferenceRepo } from './notification-preference.repo'

const IDENTITY: Identity = { username: 'wang', role: 'DE Developer' }
const FUTURE = new Date(Date.now() + 60 * 60 * 1000).toISOString()

const SAMPLE_ITEM: NotificationMessageItem = {
  id: 'n1',
  kind: 'approval.overdue',
  title: 'Approval overdue',
  summary: 'v-9',
  link: '/manual-tasks?id=v-9',
  seen: false,
  read: false,
  archived: false,
  firstSeenAt: null,
  lastSeenAt: null,
  lastReadAt: null,
  archivedAt: null,
  snoozedUntil: null,
  completedAt: null,
  severity: null,
  tags: [],
  actor: null,
  cta: [],
  createdAt: '2026-09-20T10:00:00.000Z',
}

const GLOBAL_PREFERENCE = { all: { enabled: true, readOnly: false }, channels: {} }

function harness(
  identity: Identity = IDENTITY,
  usersRows: Array<{ id: number; name: string; email: string; role: string }> = [
    { id: 7, name: 'L. Wang', email: 'wang@de.example.com', role: 'DE Developer' },
  ],
) {
  const auth = { authenticate: jest.fn().mockReturnValue(identity) }
  const users = { findAll: jest.fn().mockResolvedValue(usersRows) }
  const messages = {
    changes: new EventEmitter(),
    list: jest.fn().mockResolvedValue({ items: [SAMPLE_ITEM], nextCursor: null }),
    count: jest.fn().mockResolvedValue({ unseen: 0, unread: 0 }),
    markSeen: jest.fn().mockResolvedValue(1),
    markRead: jest.fn().mockResolvedValue(1),
    markUnread: jest.fn().mockResolvedValue(undefined),
    archive: jest.fn().mockResolvedValue(1),
    unarchive: jest.fn().mockResolvedValue(undefined),
    snooze: jest.fn().mockResolvedValue(undefined),
    unsnooze: jest.fn().mockResolvedValue(undefined),
    archiveRead: jest.fn().mockResolvedValue(0),
    getOne: jest.fn().mockResolvedValue(SAMPLE_ITEM),
    nextSnoozeExpiry: jest.fn().mockResolvedValue(null),
  }
  const preferences = {
    levelsFor: jest.fn(),
    listResolved: jest.fn().mockResolvedValue({
      global: GLOBAL_PREFERENCE,
      kinds: [
        { kind: 'approval.overdue', title: 'Approval overdue', preference: GLOBAL_PREFERENCE },
      ],
    }),
    upsert: jest.fn().mockResolvedValue(undefined),
  }
  const controller = new InboxController(
    auth as unknown as AuthService,
    users as unknown as UsersService,
    messages as unknown as NotificationMessageRepo,
    preferences as unknown as NotificationPreferenceRepo,
  )
  return { controller, auth, users, messages, preferences }
}

describe('InboxController', () => {
  it('resolves every route from the bearer token, never from a parameter', async () => {
    const { controller, auth } = harness()
    const authorization = 'Bearer tok-1'

    const calls: Array<() => Promise<unknown>> = [
      () =>
        controller.list(
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          authorization,
        ),
      () => controller.count(authorization),
      () => controller.readOne('n1', authorization),
      () => controller.unreadOne('n1', authorization),
      () => controller.archiveOne('n1', authorization),
      () => controller.unarchiveOne('n1', authorization),
      () => controller.snoozeOne('n1', { until: FUTURE }, authorization),
      () => controller.unsnoozeOne('n1', authorization),
      () => controller.bulkSeen({ ids: ['n1'] }, authorization),
      () => controller.bulkRead({ ids: ['n1'] }, authorization),
      () => controller.bulkArchive({ ids: ['n1'] }, authorization),
      () => controller.bulkArchiveRead(authorization),
      () => controller.listPreferences(authorization),
      () => controller.updateGlobalPreference({}, authorization),
      () => controller.updateKindPreference('approval.overdue', {}, authorization),
    ]

    for (const call of calls) {
      await call()
    }

    expect(auth.authenticate).toHaveBeenCalledTimes(calls.length)
    // The token, not a parameter: every call resolved to the same identity from the same header.
    for (const invocation of auth.authenticate.mock.calls) {
      expect(invocation).toEqual(['tok-1'])
    }
  })

  it('resolves the caller to the users row matching the demo email convention', async () => {
    const { controller, users, messages } = harness()
    await controller.list(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      'Bearer tok-1',
    )

    expect(users.findAll).toHaveBeenCalled()
    // subscriberId is the numeric users.id, stringified — the same value audience-resolution.ts
    // produces, which is what notification_message.subscriber_id actually stores.
    expect(messages.list).toHaveBeenCalledWith('7', expect.any(Object))
  })

  // Fix round 2. Without the `identity.username.includes('@')` branch, this resolves to
  // `alice@corp.example.com@de.example.com` — which can never equal `users.email` (the plain `claims.email`
  // `ensureFromSso` actually wrote) — and every SSO sign-in gets a 401 from every inbox route.
  it('resolves an SSO identity (username already an email, no identity.email yet) to its users row', async () => {
    const sso: Identity = { username: 'alice@corp.example.com', role: 'DE Developer' }
    const { controller, messages } = harness(sso, [
      { id: 42, name: 'Alice', email: 'alice@corp.example.com', role: 'DE Developer' },
    ])

    await controller.list(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      'Bearer tok-1',
    )

    expect(messages.list).toHaveBeenCalledWith('42', expect.any(Object))
  })

  // Fix round 2. Pins the other branch: a bare username (no `@`) must still fall through to the
  // `${username}@de.example.com` convention demo/local accounts need — a regression here would 401 every
  // demo account instead.
  it('resolves a demo identity (bare username, no "@") through the @de.example.com convention', async () => {
    const demo: Identity = { username: 'wang', role: 'DE Developer' }
    const { controller, messages } = harness(demo, [
      { id: 7, name: 'L. Wang', email: 'wang@de.example.com', role: 'DE Developer' },
    ])

    await controller.list(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      'Bearer tok-1',
    )

    expect(messages.list).toHaveBeenCalledWith('7', expect.any(Object))
  })

  it('does not mark anything read (or seen) while merely listing', async () => {
    const { controller, messages } = harness()
    await controller.list(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      'Bearer tok-1',
    )

    expect(messages.markRead).not.toHaveBeenCalled()
    expect(messages.markSeen).not.toHaveBeenCalled()
  })

  it('rejects a bulk selection larger than 200 ids', async () => {
    const { controller } = harness()
    const ids = Array.from({ length: 201 }, (_, i) => `id-${i}`)

    await expect(controller.bulkRead({ ids }, 'Bearer tok-1')).rejects.toThrow(BadRequestException)
  })

  it('rejects an empty bulk selection', async () => {
    const { controller } = harness()

    await expect(controller.bulkRead({ ids: [] }, 'Bearer tok-1')).rejects.toThrow(
      BadRequestException,
    )
  })

  it('accepts a bulk selection up to 200 ids', async () => {
    const { controller, messages } = harness()
    const ids = Array.from({ length: 200 }, (_, i) => `id-${i}`)

    await controller.bulkRead({ ids }, 'Bearer tok-1')

    expect(messages.markRead).toHaveBeenCalledWith('7', ids, expect.any(String))
  })

  it('answers 400 for a snooze into the past', async () => {
    const { controller } = harness()

    await expect(
      controller.snoozeOne('n1', { until: '2000-01-01T00:00:00.000Z' }, 'Bearer tok-1'),
    ).rejects.toThrow(BadRequestException)
  })

  it('answers 400 for a snooze with no "until"', async () => {
    const { controller } = harness()

    await expect(controller.snoozeOne('n1', {}, 'Bearer tok-1')).rejects.toThrow(
      BadRequestException,
    )
  })

  it('404s a single-item read that changed nothing, not 403', async () => {
    const { controller, messages } = harness()
    messages.markRead.mockResolvedValueOnce(0)

    await expect(controller.readOne('n1', 'Bearer tok-1')).rejects.toMatchObject({ status: 404 })
  })

  // The status code is part of the contract (docs/api/notifications.openapi.yaml's `BulkResult`
  // response is 200), and this spec calls controller methods directly rather than going over HTTP,
  // so no assertion above this one can observe a status code at all — asserting on the metadata Nest
  // itself reads is the only way this file can catch a bare `@Post` silently answering 201 again.
  it.each([
    ['bulkSeen', InboxController.prototype.bulkSeen],
    ['bulkRead', InboxController.prototype.bulkRead],
    ['bulkArchive', InboxController.prototype.bulkArchive],
    ['bulkArchiveRead', InboxController.prototype.bulkArchiveRead],
  ])('answers %s with 200, not @Post default 201', (_name, handler) => {
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler)).toBe(200)
  })

  it('resolves the "all" bulk selection against the default list filter, server-side', async () => {
    const { controller, messages } = harness()

    await controller.bulkRead({ all: true }, 'Bearer tok-1')

    expect(messages.list).toHaveBeenCalledWith(
      '7',
      expect.objectContaining({ archived: false, snoozed: false }),
    )
    expect(messages.markRead).toHaveBeenCalledWith('7', ['n1'], expect.any(String))
  })
})

// A fake express Response that records what the route wrote and hands back the `close` listener, so
// a test can end the stream and clear its two intervals instead of leaving them running into the
// next test (src/test/setup.ts's own reasoning, one layer down).
const CHANGED = 'event: changed\ndata:\n\n'

function fakeStreamResponse() {
  const listeners = new Map<string, () => void>()
  return {
    set: jest.fn(),
    write: jest.fn(),
    end: jest.fn(),
    on: jest.fn((event: string, cb: () => void) => {
      listeners.set(event, cb)
    }),
    close: () => listeners.get('close')?.(),
  }
}

describe('InboxController: GET /notifications/stream', () => {
  // `EventSource` cannot set request headers, so a browser reaches this route with its credential in
  // the query string, where proxies log it and history keeps it. That credential is a one-time stream
  // ticket (POST /api/auth/stream-ticket), never the session bearer: the real AuthService below.
  function streamHarness() {
    const h = harness()
    const auth = new RealAuthService()
    const session = auth.issueSession({ ...IDENTITY })
    const controller = new InboxController(
      auth,
      h.users as unknown as UsersService,
      h.messages as unknown as NotificationMessageRepo,
      h.preferences as unknown as NotificationPreferenceRepo,
    )
    return { ...h, controller, realAuth: auth, session }
  }

  it('opens the stream for a notifications ticket', async () => {
    const { controller, realAuth, session } = streamHarness()
    const res = fakeStreamResponse()
    await controller.stream(res as never, realAuth.issueStreamTicket(session, 'notifications'))
    res.close()
    expect(res.set).toHaveBeenCalledWith(
      expect.objectContaining({ 'Content-Type': 'text/event-stream' }),
    )
  })

  it('does not poll counts, and writes changed only for its own subscriber', async () => {
    jest.useFakeTimers()
    try {
      const { controller, realAuth, session, messages } = streamHarness()
      const res = fakeStreamResponse()
      await controller.stream(res as never, realAuth.issueStreamTicket(session, 'notifications'))

      const changed = () => res.write.mock.calls.filter((c) => c[0] === CHANGED).length
      expect(changed()).toBe(1) // the connect frame

      jest.advanceTimersByTime(20_000)
      expect(messages.count).not.toHaveBeenCalled()
      expect(changed()).toBe(1)

      messages.changes.emit('99')
      jest.advanceTimersByTime(300)
      expect(changed()).toBe(1)
      messages.changes.emit('7')
      jest.advanceTimersByTime(300)
      expect(changed()).toBe(2)

      res.close()
      expect(messages.changes.listenerCount('7')).toBe(0)
    } finally {
      jest.useRealTimers()
    }
  })

  it('coalesces 50 emits within 250 ms into one changed', async () => {
    jest.useFakeTimers()
    try {
      const { controller, realAuth, session, messages } = streamHarness()
      const res = fakeStreamResponse()
      await controller.stream(res as never, realAuth.issueStreamTicket(session, 'notifications'))
      res.write.mockClear()
      for (let i = 0; i < 50; i++) messages.changes.emit('7')
      jest.advanceTimersByTime(300)
      expect(res.write.mock.calls.filter((c) => c[0] === CHANGED)).toHaveLength(1)
      res.close()
    } finally {
      jest.useRealTimers()
    }
  })

  it('sends changed when a snooze expires, without any write, and close clears the timers', async () => {
    jest.useFakeTimers()
    try {
      const { controller, realAuth, session, messages } = streamHarness()
      messages.nextSnoozeExpiry.mockResolvedValueOnce(new Date(Date.now() + 5_000).toISOString())
      const res = fakeStreamResponse()
      await controller.stream(res as never, realAuth.issueStreamTicket(session, 'notifications'))
      await Promise.resolve()
      res.write.mockClear()
      jest.advanceTimersByTime(5_300)
      expect(res.write.mock.calls.filter((c) => c[0] === CHANGED)).toHaveLength(1)
      res.close()
      expect(jest.getTimerCount()).toBe(0)
    } finally {
      jest.useRealTimers()
    }
  })

  it('takes a ticket once: a replay is 401 before any stream header goes out', async () => {
    const { controller, realAuth, session } = streamHarness()
    const ticket = realAuth.issueStreamTicket(session, 'notifications')
    const first = fakeStreamResponse()
    await controller.stream(first as never, ticket)
    first.close()
    const replay = fakeStreamResponse()
    await expect(controller.stream(replay as never, ticket)).rejects.toBeInstanceOf(
      UnauthorizedException,
    )
    expect(replay.set).not.toHaveBeenCalled()
  })

  it('refuses the session bearer itself in the query', async () => {
    const { controller, session } = streamHarness()
    const res = fakeStreamResponse()
    await expect(controller.stream(res as never, session)).rejects.toBeInstanceOf(
      UnauthorizedException,
    )
    expect(res.set).not.toHaveBeenCalled()
  })

  it('refuses a ticket issued for another kind of stream', async () => {
    const { controller, realAuth, session } = streamHarness()
    const res = fakeStreamResponse()
    await expect(
      controller.stream(res as never, realAuth.issueStreamTicket(session, 'terminal')),
    ).rejects.toBeInstanceOf(UnauthorizedException)
  })

  it('answers 401 with no ticket, before any stream header goes out', async () => {
    const { controller } = streamHarness()
    const res = fakeStreamResponse()

    await expect(controller.stream(res as never)).rejects.toBeInstanceOf(UnauthorizedException)
    // Once a 200 and `text/event-stream` are on the wire, all that is left to say is a frame in the
    // stream, and a frame in the stream is not a 401.
    expect(res.set).not.toHaveBeenCalled()
  })
})

// A valid session whose identity has no workbench user is authenticated and only not allowed here.
// 401 means "your session is gone" to the browser, which signs out on it, so this must be a 403 or a
// person without a member row is logged out on every page load.
describe('InboxController: an authenticated identity without a workbench account', () => {
  it('answers 403, not 401, on the inbox, the count and the preferences', async () => {
    const { controller } = harness(IDENTITY, [])
    await expect(controller.count('Bearer x')).rejects.toBeInstanceOf(ForbiddenException)
    await expect(controller.listPreferences('Bearer x')).rejects.toBeInstanceOf(ForbiddenException)
  })
})
