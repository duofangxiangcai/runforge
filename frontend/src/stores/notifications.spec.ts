import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useNotificationsStore } from './notifications'

const anItem = {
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

function provider(overrides: Record<string, unknown> = {}) {
  return {
    list: vi.fn().mockResolvedValue({ items: [anItem], nextCursor: null }),
    count: vi.fn().mockResolvedValue({ unseen: 1, unread: 1 }),
    markSeen: vi.fn().mockResolvedValue({ changed: 1 }),
    markRead: vi.fn().mockResolvedValue(undefined),
    archive: vi.fn().mockResolvedValue(undefined),
    snooze: vi.fn().mockResolvedValue(undefined),
    subscribe: vi.fn().mockReturnValue(() => {}),
    ...overrides,
  }
}

describe('notifications store', () => {
  beforeEach(() => setActivePinia(createPinia()))

  it('marks what it listed as seen, and not as read', async () => {
    const p = provider()
    const store = useNotificationsStore()
    await store.connect(p as never)

    await store.refresh()

    expect(p.markSeen).toHaveBeenCalledWith(['n1'])
    expect(p.markRead).not.toHaveBeenCalled()
    // Collapsing the two would make scrolling past a notification indistinguishable from having
    // dealt with it.
  })

  it('does not re-mark what is already seen', async () => {
    const p = provider({
      list: vi.fn().mockResolvedValue({ items: [{ ...anItem, seen: true }], nextCursor: null }),
    })
    const store = useNotificationsStore()
    await store.connect(p as never)

    await store.refresh()

    expect(p.markSeen).not.toHaveBeenCalled()
  })

  it('keeps the visible list when a refresh fails', async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce({ items: [anItem], nextCursor: null })
      .mockRejectedValueOnce(new Error('offline'))
    const store = useNotificationsStore()
    await store.connect(provider({ list }) as never)
    await store.refresh()

    await store.refresh()

    expect(store.error).toContain('offline')
    expect(store.items).toHaveLength(1)
    // A dropped connection is not evidence that the person's notifications went away, and blanking
    // the panel reads as exactly that.
  })

  it('stays quiet when the deployment has no notifications configured', async () => {
    const store = useNotificationsStore()
    await store.connect(provider({ count: vi.fn().mockRejectedValue({ status: 503 }) }) as never)

    expect(store.available).toBe(false)
    expect(store.error).toBeNull()
  })

  // Fix round 1, finding 2: a 503 must read as "not configured" everywhere this store's own list
  // fetch can hit it, not only on connect()'s own count() check -- refresh() is the one place both
  // NotificationsView.vue and the bell's default page share, so this is the test that actually closes
  // the gap the review found (a view-level generic catch turning a 503 into a "load failed" banner).
  it('a 503 on refresh() itself leaves error null and available false, not a failure banner', async () => {
    const p = provider({ list: vi.fn().mockRejectedValue({ status: 503 }) })
    const store = useNotificationsStore()
    await store.connect(p as never)

    await store.refresh()

    expect(store.available).toBe(false)
    expect(store.error).toBeNull()
  })

  // Fix round 1, minor: markRead/markUnread must only adjust the local `unread` count when the item
  // is actually present locally -- otherwise an id acted on from a list this store never fetched
  // (the history page's own filtered pages, which do not always land in `items`) blindly decrements
  // or increments a count this store has no evidence about, exactly the bug already fixed in
  // archive().
  it('does not adjust the unread count for an id markRead cannot find locally', async () => {
    const p = provider()
    const store = useNotificationsStore()
    await store.connect(p as never)
    await store.refresh()
    const before = store.unread

    await store.markRead('not-in-items')

    expect(p.markRead).toHaveBeenCalledWith('not-in-items')
    expect(store.unread).toBe(before)
  })

  it('refetches when the stream says the inbox changed', async () => {
    let fire = () => {}
    const p = provider({
      subscribe: vi.fn().mockImplementation((h: () => void) => {
        fire = h
        return () => {}
      }),
    })
    const store = useNotificationsStore()
    await store.connect(p as never)
    store.startListing()
    await store.refresh()

    fire()
    await Promise.resolve()

    expect(p.list).toHaveBeenCalledTimes(2)
  })

  // The same rule from the other side, and the defect the lister COUNT replaced a flag to fix: the
  // bell is mounted in the top bar of every page and never unmounts, so a flag set by the first
  // `refresh()` stayed set for the rest of the session. Every stream event after that listed behind
  // a shut panel and marked the new notifications seen, and the unseen dot never lit again.
  it('a stream event after the list has left the screen refreshes the counts only', async () => {
    let fire = () => {}
    const p = provider({
      subscribe: vi.fn().mockImplementation((h: () => void) => {
        fire = h
        return () => {}
      }),
    })
    const store = useNotificationsStore()
    await store.connect(p as never)
    store.startListing()
    await store.refresh()
    store.stopListing()
    p.list.mockClear()
    p.markSeen.mockClear()
    p.count.mockClear()

    fire()
    await Promise.resolve()

    expect(p.list).not.toHaveBeenCalled()
    expect(p.markSeen).not.toHaveBeenCalled()
    expect(p.count).toHaveBeenCalled()
  })

  // Two places can be showing a list at once -- the bell's panel is in the top bar of
  // `/notifications` too. Its close must withdraw only its own declaration, or the page underneath
  // stops live-updating the moment somebody opens and closes the bell on it.
  it('one lister leaving does not stop the other from re-listing', async () => {
    let fire = () => {}
    const p = provider({
      subscribe: vi.fn().mockImplementation((h: () => void) => {
        fire = h
        return () => {}
      }),
    })
    const store = useNotificationsStore()
    await store.connect(p as never)
    store.startListing()
    store.startListing()
    await store.refresh()
    store.stopListing()
    p.list.mockClear()

    fire()
    await Promise.resolve()

    expect(p.list).toHaveBeenCalledTimes(1)
  })

  // Fix round 2: `items` is one shared slot between the bell's default page and the history page's
  // own filter (fix round 1's own documented trade-off). Without this, an implicit refresh --
  // another tab or person's SSE `changed` event, not anything this person did -- silently replaces an
  // "Archived" page with the default active one: the dropdown still reads "Archived", but the rows
  // underneath are active notifications, with no error and no visible reset.
  it('an implicit refresh (the stream firing) reuses the last explicit filter, not the default', async () => {
    let fire = () => {}
    const p = provider({
      subscribe: vi.fn().mockImplementation((h: () => void) => {
        fire = h
        return () => {}
      }),
    })
    const store = useNotificationsStore()
    await store.connect(p as never)
    store.startListing()
    await store.refresh({ archived: true })
    p.list.mockClear()

    fire()
    await Promise.resolve()

    expect(p.list).toHaveBeenCalledWith({ limit: 25, archived: true })
  })

  // Fix round 2, minor: the bell is mounted on every authenticated page, including `/notifications`,
  // which connects itself too (defensively -- see that view's own comment). Both calling connect()
  // in the same tick must not tear down whichever one got there first.
  it('connect() called twice does not open a second subscription', async () => {
    const firstUnsubscribe = vi.fn()
    const p = provider({ subscribe: vi.fn().mockReturnValue(firstUnsubscribe) })
    const store = useNotificationsStore()

    await store.connect(p as never)
    await store.connect(p as never)

    expect(p.subscribe).toHaveBeenCalledTimes(1)
    expect(firstUnsubscribe).not.toHaveBeenCalled()
  })
})
