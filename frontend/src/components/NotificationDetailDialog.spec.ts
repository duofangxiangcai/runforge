// The whole-notification view (Task 7): the list truncates the summary and only ever marks `seen`;
// this dialog is the one place a click means "read", and it renders untruncated from whatever item
// the store already has — never a fetch of its own. The dialog is mocked to a minimal stub set (same
// posture as ManualActionDialog.spec.ts): it renders its slots unconditionally so the dialog's own
// `item !== null` gating is what these tests exercise, not the stub's internals.
import { vi, it, expect, describe, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const { t } = vi.hoisted(() => {
  const t = (k: string, vals?: Record<string, unknown>) =>
    vals ? `${k} ${Object.values(vals).join(' ')}` : k
  return { t }
})

vi.mock('@/i18n/composable', () => ({
  useI18n: () => ({ t, locale: 'en' }),
}))

// 组件从 element-plus import ElButton/ElDialog，stub 必须注册在 VTU 全局，
// 而不是 composable mock 里（组件自己 import 的组件不受 composable mock 影响）。
const dialogStubs = {
  ElDialog: {
    name: 'ElDialog',
    props: ['modelValue'],
    emits: ['update:modelValue'],
    template:
      '<div><div class="header"><slot name="header" /></div><slot /><div class="footer"><slot name="footer" /></div></div>',
  },
  ElButton: {
    name: 'ElButton',
    props: ['icon', 'color', 'size'],
    emits: ['click'],
    template: '<button @click="$emit(\'click\')"><slot /></button>',
  },
  ElTag: { name: 'ElTag', template: '<span class="tag"><slot /></span>' },
}

const { store } = vi.hoisted(() => ({
  store: {
    markRead: vi.fn().mockResolvedValue(undefined),
    markUnread: vi.fn().mockResolvedValue(undefined),
    archive: vi.fn().mockResolvedValue(undefined),
    unarchive: vi.fn().mockResolvedValue(undefined),
    snooze: vi.fn().mockResolvedValue(undefined),
    unsnooze: vi.fn().mockResolvedValue(undefined),
  },
}))

vi.mock('@/stores/notifications', () => ({
  useNotificationsStore: () => store,
}))

// Fix round 1, finding 3: `link` is documented as an in-app path, so opening it must go through the
// SPA's own router, never a full page load. `push` is the one thing this spec needs to assert on.
const { routerPush } = vi.hoisted(() => ({ routerPush: vi.fn() }))
vi.mock('vue-router', () => ({
  useRouter: () => ({ push: routerPush }),
}))

import { mount, config } from '@vue/test-utils'
import NotificationDetailDialog from './NotificationDetailDialog.vue'

// 全局注册 stub（不还原，本 spec 文件独立 worker）。
config.global.stubs = { ...config.global.stubs, ...dialogStubs }

const BASE = {
  id: 'n1',
  kind: 'approval.overdue',
  title: 'Approval overdue',
  summary:
    'This is the full summary text, long enough that a list row would truncate it but this dialog must not: v-9 has been waiting for a decision since yesterday morning.',
  link: '/manual-tasks?id=v-9',
  seen: true,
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

describe('NotificationDetailDialog', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    store.markRead.mockClear()
    store.markUnread.mockClear()
    routerPush.mockClear()
  })

  it('marks the notification read on open', () => {
    mount(NotificationDetailDialog, { props: { item: { ...BASE, read: false } } })

    expect(store.markRead).toHaveBeenCalledTimes(1)
    expect(store.markRead).toHaveBeenCalledWith('n1')
  })

  it('does not mark read again when the same already-read item is reopened', async () => {
    const wrapper = mount(NotificationDetailDialog, {
      props: { item: { ...BASE, read: false } },
    })
    expect(store.markRead).toHaveBeenCalledTimes(1)

    // The store would have patched `read` to true by now; simulate that and simulate a close/reopen
    // of the very same notification.
    await wrapper.setProps({ item: null })
    await wrapper.setProps({ item: { ...BASE, read: true } })

    expect(store.markRead).toHaveBeenCalledTimes(1)
  })

  it('renders no Open button when link is null', () => {
    const wrapper = mount(NotificationDetailDialog, {
      props: { item: { ...BASE, link: null, read: true } },
    })

    expect(wrapper.text()).not.toContain('notification.detail.open')
  })

  it('renders an Open button when link is present', () => {
    const wrapper = mount(NotificationDetailDialog, {
      props: { item: { ...BASE, read: true } },
    })

    expect(wrapper.text()).toContain('notification.detail.open')
  })

  it('opens the link through the router, not a full page load', async () => {
    const assign = vi.fn()
    const originalLocation = window.location
    // `window.location` is not configurable by default in jsdom; replace it for this test only.
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, assign },
    })

    const wrapper = mount(NotificationDetailDialog, {
      props: { item: { ...BASE, read: true } },
    })
    const openButton = wrapper
      .findAll('button')
      .find((b) => b.text() === 'notification.detail.open')
    await openButton!.trigger('click')

    expect(routerPush).toHaveBeenCalledWith('/manual-tasks?id=v-9')
    expect(assign).not.toHaveBeenCalled()

    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation })
  })

  it('renders the full summary untruncated', () => {
    const wrapper = mount(NotificationDetailDialog, {
      props: { item: { ...BASE, read: true } },
    })

    expect(wrapper.text()).toContain(BASE.summary)
  })

  it('renders nothing item-specific when no item is open', () => {
    const wrapper = mount(NotificationDetailDialog, { props: { item: null } })

    expect(store.markRead).not.toHaveBeenCalled()
    expect(wrapper.text()).not.toContain(BASE.summary)
  })
})
