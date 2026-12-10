// The bell is mounted in the top bar of EVERY authenticated page, and listing is what marks
// notifications seen. So the one property this file exists to pin is that mounting fetches COUNTS
// and nothing else: before this, `onMounted` called `refresh()`, which listed the inbox and marked
// every unseen item seen, so the unread dot cleared about a second after any page load without the
// person ever opening the panel. The design record names that exact failure in its own table as the
// thing this feature exists to avoid, and the component had no spec at all.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'

const { provider, onChange } = vi.hoisted(() => {
  const onChange = { current: null as null | (() => void) }
  const provider = {
    count: vi.fn(),
    list: vi.fn(),
    markSeen: vi.fn(),
    markRead: vi.fn(),
    markUnread: vi.fn(),
    archive: vi.fn(),
    unarchive: vi.fn(),
    snooze: vi.fn(),
    unsnooze: vi.fn(),
    markAllRead: vi.fn(),
    archiveRead: vi.fn(),
    subscribe: vi.fn((cb: () => void) => {
      onChange.current = cb
      return () => {
        onChange.current = null
      }
    }),
    listPreferences: vi.fn(),
    updateGlobalPreference: vi.fn(),
    updateKindPreference: vi.fn(),
  }
  return { provider, onChange }
})

vi.mock('@/i18n/composable', () => ({ useI18n: () => ({ t: (k: string) => k }) }))
vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => ({ currentUser: { username: 'wang' } }) }))
vi.mock('@/agent/runStatus', () => ({ demoToken: (u?: string) => `demo-${u}` }))
vi.mock('@/notification/provider', () => ({
  createFetchNotificationProvider: () => provider,
}))
vi.mock('@/components/NotificationList.vue', () => ({
  default: { name: 'NotificationList', template: '<div class="list-stub" />' },
}))
vi.mock('@/components/NotificationDetailDialog.vue', () => ({
  default: { name: 'NotificationDetailDialog', template: '<div class="detail-stub" />' },
}))

import { useNotificationsStore } from '@/stores/notifications'
import NotificationBell from './NotificationBell.vue'

const UNSEEN_ITEM = {
  id: 'n1',
  kind: 'approval.overdue',
  title: 'Approval overdue',
  summary: 'v-9',
  link: '/manual-tasks?id=v-9',
  seen: false,
  read: false,
  archived: false,
  snoozedUntil: null,
  severity: null,
  tags: [],
  actor: null,
  cta: [],
  createdAt: '2026-09-20T10:00:00.000Z',
}

// A popover that a test can open: the real Ui one is driven by `v-model:visible`, so the stub
// only has to emit `update:visible`.
const stubs = {
  ElPopover: {
    props: ['visible'],
    emits: ['update:visible'],
    template: `<div><slot name="reference" /><button class="open-panel" @click="$emit('update:visible', true)" /><button class="close-panel" @click="$emit('update:visible', false)" /><slot /></div>`,
  },
  ElBadge: { template: '<div><slot /></div>' },
  ElButton: { template: '<button><slot /></button>' },
}

function mountBell() {
  return mount(NotificationBell, { global: { stubs } })
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  onChange.current = null
  provider.count.mockResolvedValue({ unseen: 1, unread: 1 })
  provider.list.mockResolvedValue({ items: [UNSEEN_ITEM], nextCursor: null })
  provider.markSeen.mockResolvedValue({ changed: 1 })
  provider.markAllRead.mockResolvedValue({ changed: 1 })
})

describe('NotificationBell', () => {
  it('fetches counts on mount and marks NOTHING seen', async () => {
    mountBell()
    await flushPromises()

    expect(provider.count).toHaveBeenCalledTimes(1)
    expect(provider.list).not.toHaveBeenCalled()
    expect(provider.markSeen).not.toHaveBeenCalled()
  })

  it('still has the unread badge after mounting', async () => {
    mountBell()
    await flushPromises()

    // The point of fetching counts rather than the list: the dot for what the person has NOT looked
    // at is still there a second after the page loaded.
    expect(useNotificationsStore().unseen).toBe(1)
  })

  it('lists and marks seen when the person opens the panel', async () => {
    const w = mountBell()
    await flushPromises()
    vi.clearAllMocks()
    provider.count.mockResolvedValue({ unseen: 0, unread: 1 })

    await w.find('.open-panel').trigger('click')
    await flushPromises()

    expect(provider.list).toHaveBeenCalledTimes(1)
    expect(provider.markSeen).toHaveBeenCalledWith(['n1'])
  })

  it('does not mark anything seen when the stream fires while the panel is shut', async () => {
    // "Your inbox changed" arriving in the background is not the person looking at the list.
    mountBell()
    await flushPromises()
    vi.clearAllMocks()
    provider.count.mockResolvedValue({ unseen: 2, unread: 2 })

    onChange.current?.()
    await flushPromises()

    expect(provider.count).toHaveBeenCalledTimes(1)
    expect(provider.list).not.toHaveBeenCalled()
    expect(provider.markSeen).not.toHaveBeenCalled()
  })

  it('does refresh the list on a stream signal while the panel is open', async () => {
    const w = mountBell()
    await flushPromises()
    await w.find('.open-panel').trigger('click')
    await flushPromises()
    vi.clearAllMocks()
    provider.count.mockResolvedValue({ unseen: 0, unread: 1 })

    onChange.current?.()
    await flushPromises()

    expect(provider.list).toHaveBeenCalledTimes(1)
  })

  // WHILE open, not EVER opened. This component never unmounts -- it is in the top bar of every
  // authenticated page -- so a store flag latched by the panel's first open stayed latched for the
  // whole session, and every stream event afterwards listed behind a shut panel and marked the new
  // notifications seen. The dot then never lit again for the rest of that session.
  it('stops refreshing the list once the panel is shut again', async () => {
    const w = mountBell()
    await flushPromises()
    await w.find('.open-panel').trigger('click')
    await flushPromises()
    await w.find('.close-panel').trigger('click')
    await flushPromises()
    vi.clearAllMocks()
    provider.count.mockResolvedValue({ unseen: 2, unread: 2 })

    onChange.current?.()
    await flushPromises()

    expect(provider.list).not.toHaveBeenCalled()
    expect(provider.markSeen).not.toHaveBeenCalled()
    expect(provider.count).toHaveBeenCalledTimes(1)
  })
})
