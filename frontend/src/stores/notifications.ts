import { ref } from 'vue'
import { defineStore } from 'pinia'
import { httpStatus } from '@/notification/httpStatus'
import type {
  ListNotificationsQuery,
  Notification,
  NotificationProvider,
} from '@/notification/contract'

function describeError(err: unknown): string {
  if (err instanceof Error) return err.message
  return 'Failed to reach the notification service'
}

// The inbox store. Its whole job is `seen` vs `read`: `refresh()` is what marks something seen (the
// rule that makes listing the badge-clearing act), and every other action here is what marks
// something read — never the reverse. See the store's produced surface in task-7-brief.md.
export const useNotificationsStore = defineStore('notifications', () => {
  const items = ref<Notification[]>([])
  const nextCursor = ref<string | null>(null)
  // The filter behind whatever `items` currently holds — `items` is one shared slot between the
  // bell's default page and the history page's own filter (fix round 1's own documented trade-off),
  // so an IMPLICIT refresh (the SSE stream firing, a bare `markAllRead()`) has to remember what was
  // on screen rather than silently falling back to the default `{}` page. Set only by an EXPLICIT
  // `refresh(filter)` call (fix round 2) — see `refresh()`'s own comment.
  const lastFilter = ref<ListNotificationsQuery>({})
  const unseen = ref(0)
  const unread = ref(0)
  const loading = ref(false)
  const error = ref<string | null>(null)
  // False only once the deployment has told us (via a 503 on `count`) that it carries no
  // notification configuration at all — not merely "the last request failed". Defaults true so the
  // bell renders normally until connect() has had a chance to ask.
  const available = ref(true)
  // How many places are CURRENTLY showing a list. Listing is what marks things seen, so an IMPLICIT
  // refresh — the SSE stream firing — may only re-list while somebody is actually looking at one:
  // the bell is mounted in the top bar of every page and connects on mount, so a `changed` event
  // arriving while the panel is shut would clear the unread dot for a person who never opened it.
  // That is the exact failure the design record's table names ("Opening the list marks everything
  // read, and the person loses track of what they had actually opened"), reached by a different
  // route. With nothing on screen, a stream signal refreshes the COUNTS only.
  //
  // CURRENTLY, not EVER: a latch set by the first `refresh()` and cleared only by `dispose()` was
  // the same defect one step along. The bell never unmounts, so once the panel had been opened once
  // the latch stayed set for the whole session, and every later stream event listed and marked seen
  // behind a shut panel — the dot never came back.
  //
  // A COUNT rather than a flag because two places can be showing a list at once: the bell is in the
  // top bar of `/notifications` as well, so its panel closing there must not withdraw the page's own
  // list.
  const listers = ref(0)

  // Scoped to this store instance's own setup() closure (not module scope): a fresh Pinia in each
  // test must not see a provider or subscription a previous instance left behind.
  let provider: NotificationProvider | null = null
  let unsubscribe: (() => void) | null = null

  function requireProvider(): NotificationProvider {
    if (!provider) throw new Error('useNotificationsStore(): connect() has not been called yet')
    return provider
  }

  // Refreshes only the badge counts. Kept separate from refresh()'s list fetch: a caller that only
  // cares about the dot (the bell, before the panel is ever opened) does not need a page of items.
  async function refreshCounts(): Promise<void> {
    try {
      const counts = await requireProvider().count()
      unseen.value = counts.unseen
      unread.value = counts.unread
      available.value = true
    } catch (err) {
      if (httpStatus(err) === 503) {
        available.value = false
        error.value = null
        return
      }
      // A count failure on its own is left unsurfaced: refresh() is the path that sets `error`, and
      // a stale badge is preferable to blanking it over a request the person never asked for.
    }
  }

  // Wires the store to a real (or stub) provider, and asks it once whether this deployment even has
  // notifications configured — a 503 here means "quiet", not "broken" (see refreshCounts above).
  // Does not itself fetch the list; the caller decides when to call refresh().
  //
  // Idempotent on the subscription: the bell is mounted in the top bar on every authenticated page —
  // including `/notifications`, which connects itself too (defensively; see its own comment) — so
  // both can call connect() within the same tick. Without this, the second call's `unsubscribe?.()`
  // tore down the first call's EventSource moments after it opened (fix round 2).
  async function connect(p: NotificationProvider): Promise<void> {
    provider = p
    unsubscribe ??= p.subscribe(() => {
      // Counts only while nothing is on screen — see `listers` above. While the panel or the
      // history page is showing a list, "your inbox changed" means re-show what is on screen.
      if (listers.value > 0) void refresh()
      else void refreshCounts()
    })
    await refreshCounts()
  }

  // Declared by whoever puts a list on screen — the bell's panel while it is open, the history page
  // while it is mounted — and withdrawn when it leaves. Deliberately NOT inferred from `refresh()`:
  // a fetch says a list was put up, never that it is still up, and that gap is what turned the old
  // flag into a one-way latch.
  function startListing(): void {
    listers.value += 1
  }

  function stopListing(): void {
    if (listers.value > 0) listers.value -= 1
  }

  function patchItem(id: string, patch: Partial<Notification>): void {
    const idx = items.value.findIndex((i) => i.id === id)
    if (idx === -1) return
    items.value = [
      ...items.value.slice(0, idx),
      { ...items.value[idx], ...patch },
      ...items.value.slice(idx + 1),
    ]
  }

  // Listing is what makes something seen. Only acting makes it read.
  //
  // `filter` is what lets every page that lists notifications — the bell's default page and the
  // history page's archived/unread/snoozed views alike — share this ONE place where that rule lives,
  // rather than a page that reads the provider directly and never calls markSeen at all (fix round 1,
  // finding 1).
  //
  // Explicit vs. implicit (fix round 2): a caller that PASSES a filter (including `{}` for "back to
  // the default") is stating what belongs on screen, and that becomes the new `lastFilter`. A caller
  // that passes nothing — the SSE subscription firing, `unarchive()`/`unsnooze()`'s own refetch, a
  // bare `markAllRead()`/`archiveRead()` — means "something changed, re-show whatever is already on
  // screen", and reuses `lastFilter` rather than quietly resetting the shared slot to the default
  // page. `cursor` is deliberately NOT remembered: it is a one-off "give me the next page" for THIS
  // call only (a load-more click) — remembering it would turn the next implicit refresh into an
  // accidental continuation of a stale page instead of a fresh replace of page 1.
  async function refresh(filter?: ListNotificationsQuery): Promise<void> {
    const effective = filter ?? lastFilter.value
    if (filter !== undefined) {
      const persisted = { ...filter }
      delete persisted.cursor
      lastFilter.value = persisted
    }
    loading.value = true
    try {
      const page = await requireProvider().list({ limit: 25, ...effective })
      items.value = effective.cursor ? [...items.value, ...page.items] : page.items
      nextCursor.value = page.nextCursor
      error.value = null
      const unseenIds = page.items.filter((i) => !i.seen).map((i) => i.id)
      if (unseenIds.length > 0) await requireProvider().markSeen(unseenIds)
      await refreshCounts()
    } catch (err) {
      // The previously loaded list is deliberately kept; 503 means the deployment has no
      // notification configuration, which is not a failure and must not surface as one.
      if (httpStatus(err) === 503) {
        available.value = false
        error.value = null
      } else {
        error.value = describeError(err)
      }
    } finally {
      loading.value = false
    }
  }

  async function markRead(id: string): Promise<void> {
    const item = items.value.find((i) => i.id === id)
    if (item?.read) return
    await requireProvider().markRead(id)
    patchItem(id, { read: true })
    // Only adjusted when the item is actually present locally and known unread: an id acted on from
    // outside `items` (the history page's own filtered fetch, which does not always land in this
    // array — see NotificationList.vue's own comment) is a case this store has no local knowledge
    // of, and guessing "it must have been unread" is exactly how the badge over/under-counts.
    if (item && !item.read && unread.value > 0) unread.value -= 1
  }

  async function markUnread(id: string): Promise<void> {
    const item = items.value.find((i) => i.id === id)
    if (item && !item.read) return
    await requireProvider().markUnread(id)
    patchItem(id, { read: false })
    if (item?.read) unread.value += 1
  }

  // Archiving also marks read (matching the route), so the item leaves both the visible list and the
  // unread count in one step.
  async function archive(id: string): Promise<void> {
    const item = items.value.find((i) => i.id === id)
    await requireProvider().archive(id)
    items.value = items.value.filter((i) => i.id !== id)
    if (item && !item.read && unread.value > 0) unread.value -= 1
  }

  async function unarchive(id: string): Promise<void> {
    await requireProvider().unarchive(id)
    await refresh()
  }

  async function snooze(id: string, until: string): Promise<void> {
    await requireProvider().snooze(id, until)
    // A snoozed item is excluded from both the list and the counts until it expires — no timer
    // anywhere, it simply stops matching the next query.
    items.value = items.value.filter((i) => i.id !== id)
    await refreshCounts()
  }

  async function unsnooze(id: string): Promise<void> {
    await requireProvider().unsnooze(id)
    await refresh()
  }

  // `filter` is threaded straight to the refetch, so a caller mid-way through the history page's own
  // filter (e.g. "Archived") does not have its list silently reset to the default one.
  async function markAllRead(filter?: ListNotificationsQuery): Promise<void> {
    await requireProvider().markAllRead()
    await refresh(filter)
  }

  async function archiveRead(filter?: ListNotificationsQuery): Promise<void> {
    await requireProvider().archiveRead()
    await refresh(filter)
  }

  function dispose(): void {
    unsubscribe?.()
    unsubscribe = null
    provider = null
    listers.value = 0
  }

  return {
    items,
    nextCursor,
    unseen,
    unread,
    loading,
    error,
    available,
    connect,
    startListing,
    stopListing,
    refresh,
    markRead,
    markUnread,
    archive,
    unarchive,
    snooze,
    unsnooze,
    markAllRead,
    archiveRead,
    dispose,
  }
})
