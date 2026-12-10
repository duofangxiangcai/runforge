// Fix round 1: this view used to hold its own local list, fetched with its own provider call,
// entirely bypassing the store -- which meant visiting `/notifications` never called `markSeen`
// (finding 1) and a 503 fell through the view's own generic catch into a "load failed" banner
// instead of the store's own "not configured" handling (finding 2). It now lists through
// `useNotificationsStore().refresh(filter)`, the one place both rules live (see notifications.ts and
// notifications.spec.ts). These two tests prove the wiring at the view, not just the store.
import { vi, it, expect, describe, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const { t, confirm } = vi.hoisted(() => {
  const t = (k: string) => k
  return { t, confirm: vi.fn() }
})

vi.mock('element-plus', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, ElMessageBox: { confirm } }
})

vi.mock('@/i18n/composable', () => ({
  useI18n: () => ({ t, locale: 'en' }),
  // Only the three components NotificationDetailDialog.vue imports directly need a real stub --
  // everything else in this tree (UiPage, ElEmpty, ElAlert, ElDropdown,
  // NotificationList's own Ui* tags) resolves through global registration, which this test never
  // installs, so it falls back to an inert unresolved element rather than throwing. UiEmpty is
  // given a minimal template anyway, purely so the "not configured" message is visible to `wrapper.text()`.
  ElDialog: {
    name: 'ElDialog',
    props: ['modelValue'],
    template: '<div><slot /></div>',
  },
  ElButton: { name: 'ElButton', template: '<button><slot /></button>' },
  ElMessageBox: { confirm },
  ElTag: { name: 'ElTag', template: '<span><slot /></span>' },
  ElEmpty: {
    name: 'ElEmpty',
    props: ['description'],
    template: '<div class="empty">{{ description }}</div>',
  },
}))

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
}))

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({ currentUser: { username: 'lorin' } }),
}))

const ITEM = {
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

function makeProvider(overrides: Record<string, unknown> = {}) {
  return {
    list: vi.fn().mockResolvedValue({ items: [ITEM], nextCursor: null }),
    count: vi.fn().mockResolvedValue({ unseen: 1, unread: 1 }),
    markSeen: vi.fn().mockResolvedValue({ changed: 1 }),
    markRead: vi.fn().mockResolvedValue(undefined),
    markUnread: vi.fn().mockResolvedValue(undefined),
    archive: vi.fn().mockResolvedValue(undefined),
    unarchive: vi.fn().mockResolvedValue(undefined),
    snooze: vi.fn().mockResolvedValue(undefined),
    unsnooze: vi.fn().mockResolvedValue(undefined),
    markAllRead: vi.fn().mockResolvedValue({ changed: 0 }),
    archiveRead: vi.fn().mockResolvedValue({ changed: 0 }),
    subscribe: vi.fn().mockReturnValue(() => {}),
    listPreferences: vi.fn(),
    updateGlobalPreference: vi.fn(),
    updateKindPreference: vi.fn(),
    ...overrides,
  }
}

const { createFetchNotificationProvider } = vi.hoisted(() => ({
  createFetchNotificationProvider: vi.fn(),
}))
vi.mock('@/notification/provider', () => ({ createFetchNotificationProvider }))

import { flushPromises, mount } from '@vue/test-utils'
import { useNotificationsStore } from '@/stores/notifications'
import NotificationsView from './NotificationsView.vue'

// UiEmpty is referenced as a bare global tag in both NotificationsView.vue and
// NotificationList.vue (global auto-registration, never locally imported), so the module-level mock
// above cannot intercept it -- only `global.stubs` resolves a component by tag name regardless of how
// it was brought in. A real template (not `true`) so the "not configured" test can read its text.
const stubs = {
  ElEmpty: { props: ['description'], template: '<div class="empty">{{ description }}</div>' },
  // Auto-stubs (VTU's `true`): forward every slot (named and default) so `#header` and the rest of
  // this view's content still render, just without Ui's own chrome -- and this quiets the
  // "Failed to resolve component" warnings the unresolved-custom-element fallback otherwise logs for
  // every one of these on every render.
  // Not `true` here: UiPage's own auto-stub does not forward the unnamed default slot the way
  // the other auto-stubs below do, which silently dropped this view's whole body in an earlier
  // version of this test. An explicit template is what actually renders `#header` and the rest.
  AppPage: { template: '<div><slot name="header" /><slot /></div>' },
  ElAlert: { props: ['title'], template: '<div class="alert">{{ title }}<slot /></div>' },
  ElRadio: true,
  ElButton: { template: '<button v-bind="$attrs"><slot /></button>' },
  ElTag: true,
  AppIcon: true,
}

describe('NotificationsView', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('marks the page it loaded seen (finding 1: the history page must not skip this)', async () => {
    const provider = makeProvider()
    createFetchNotificationProvider.mockReturnValue(provider)

    mount(NotificationsView, { global: { stubs } })
    await flushPromises()

    expect(provider.list).toHaveBeenCalled()
    expect(provider.markSeen).toHaveBeenCalledWith(['n1'])
  })

  it('treats a 503 as "not configured", not a load failure (finding 2)', async () => {
    const provider = makeProvider({ list: vi.fn().mockRejectedValue({ status: 503 }) })
    createFetchNotificationProvider.mockReturnValue(provider)

    const wrapper = mount(NotificationsView, { global: { stubs } })
    await flushPromises()

    const store = useNotificationsStore()
    expect(store.available).toBe(false)
    expect(store.error).toBeNull()
    // The dead string from the locale file is now referenced: this is the wiring finding 2 says was
    // missing, not just the flag.
    expect(wrapper.text()).toContain('notification.view.unavailable')
    expect(wrapper.text()).not.toContain('notification.view.loadFailed')
  })

  it('shows the load error with a retry instead of an empty list', async () => {
    const provider = makeProvider({ list: vi.fn().mockRejectedValue(new Error('boom')) })
    createFetchNotificationProvider.mockReturnValue(provider)

    const wrapper = mount(NotificationsView, { global: { stubs } })
    await flushPromises()

    expect(wrapper.find('[data-test="load-error-retry"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('notification.view.loadFailed')
    expect(wrapper.text()).not.toContain('notification.view.empty')
  })

  it('confirms before archiving read notifications and skips it when declined', async () => {
    const provider = makeProvider({
      list: vi.fn().mockResolvedValue({ items: [{ ...ITEM, read: true }], nextCursor: null }),
    })
    createFetchNotificationProvider.mockReturnValue(provider)
    confirm.mockRejectedValueOnce('cancel')

    const wrapper = mount(NotificationsView, { global: { stubs } })
    await flushPromises()
    await wrapper.find('[data-test="archive-read"]').trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(provider.archiveRead).not.toHaveBeenCalled()

    confirm.mockResolvedValueOnce('confirm')
    await wrapper.find('[data-test="archive-read"]').trigger('click')
    await flushPromises()
    expect(provider.archiveRead).toHaveBeenCalledTimes(1)
  })

  it('disables archiving when nothing in view has been read', async () => {
    createFetchNotificationProvider.mockReturnValue(makeProvider())
    const wrapper = mount(NotificationsView, { global: { stubs } })
    await flushPromises()
    expect(wrapper.find('[data-test="archive-read"]').attributes('disabled')).toBeDefined()
  })
})
