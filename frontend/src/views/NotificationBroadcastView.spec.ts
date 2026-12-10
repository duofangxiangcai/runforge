// Fix round 1, finding 2: this view had no spec at all. Three things actually matter here: a
// non-Admin never reaches the compose form (the real gate is server-side, `BroadcastController`'s
// 403 -- this is only the convenience layer), sending posts the audience and body the form holds,
// and an empty title or summary refuses to send rather than posting an incomplete announcement.
//
// Stub posture copied from ApprovalConfigsView.spec.ts (the other Ui-form view in this repo with
// a UiRadio/UiInput/UiSwitch compose form): each stub mirrors the real component's
// `v-model` / `update:modelValue` contract read out of the `.d.ts` files, not an invented shape.
import { describe, expect, it, vi, beforeEach } from 'vitest'

const { t, confirm } = vi.hoisted(() => {
  const confirm = vi.fn()
  const t = (k: string, vals?: Record<string, unknown>) => {
    if (!vals) return k
    return `${k} ${Object.values(vals).join(' ')}`
  }
  return { t, confirm }
})

vi.mock('element-plus', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, ElMessageBox: { confirm } }
})
vi.mock('@/i18n/composable', () => ({
  useI18n: () => ({ t, locale: 'en' }),
}))

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => authStore,
}))

import { mount, flushPromises } from '@vue/test-utils'
import NotificationBroadcastView from './NotificationBroadcastView.vue'

let authStore: {
  isAdmin: boolean
  currentUser: { username: string } | null
  token: string | null
}

const stubs = {
  AppPage: { template: '<div><slot name="header" /><slot /></div>' },
  ElEmpty: {
    props: ['description'],
    template: '<div class="empty">{{ description }}</div>',
  },
  ElAlert: {
    props: ['title', 'type'],
    template: '<div class="alert" :data-type="type">{{ title }}<slot /></div>',
  },
  ElCard: {
    props: ['title'],
    template: '<section class="card">{{ title }}<slot /></section>',
  },
  ElFormItem: {
    props: ['label'],
    template: '<div class="form-item">{{ label }}<slot /></div>',
  },
  ElButton: {
    props: ['disabled'],
    template: '<button :disabled="disabled"><slot /></button>',
  },
  ElInput: {
    props: ['modelValue', 'type'],
    emits: ['update:modelValue'],
    template: `
      <textarea
        v-if="type === 'textarea'"
        :value="modelValue"
        @input="$emit('update:modelValue', $event.target.value)"
      />
      <input
        v-else
        :value="modelValue"
        @input="$emit('update:modelValue', $event.target.value)"
      />
    `,
  },
  ElRadioGroup: {
    props: ['modelValue'],
    emits: ['update:modelValue'],
    template:
      '<div class="radio" @click="$emit(\'update:modelValue\', $event.target.getAttribute(\'data-value\'))"><slot /></div>',
  },
  ElRadioButton: {
    props: ['value'],
    template: '<span class="radio-item" :data-value="value"><slot /></span>',
  },
  ElSelect: {
    props: ['modelValue', 'options'],
    emits: ['update:modelValue'],
    template: `
      <select class="role-select" :value="modelValue" @change="$emit('update:modelValue', $event.target.value)">
        <option v-for="o in options" :key="o.value" :value="o.value">{{ o.label }}</option>
        <slot />
      </select>
    `,
  },
  ElOption: {
    props: ['label', 'value'],
    template: '<option :value="value">{{ label }}</option>',
  },
  ElSwitch: {
    props: ['modelValue'],
    emits: ['update:modelValue'],
    template: `
      <input
        type="checkbox"
        :checked="modelValue"
        @change="$emit('update:modelValue', $event.target.checked)"
      />
    `,
  },
}

function stubFetch(
  status = 202,
  body: unknown = { dedupeKey: 'announcement.broadcast:abc', recipients: 3 },
) {
  return vi.fn(async (_url: string, _init?: RequestInit) => ({
    ok: status >= 200 && status < 300,
    status,
    statusText: 'status',
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  }))
}

describe('NotificationBroadcastView', () => {
  beforeEach(() => {
    authStore = { isAdmin: true, currentUser: { username: 'admin' }, token: 'demo-admin' }
    confirm.mockReset()
    confirm.mockResolvedValue('confirm')
  })

  it('does not show the compose form to a non-Admin', async () => {
    authStore = { isAdmin: false, currentUser: { username: 'alice' }, token: 'demo-alice' }
    vi.stubGlobal('fetch', stubFetch())

    const w = mount(NotificationBroadcastView, { global: { stubs } })
    await flushPromises()

    expect(w.find('.empty').exists()).toBe(true)
    expect(w.find('.card').exists()).toBe(false)
    expect(w.find('button').exists()).toBe(false)
  })

  it('refuses to send an empty title or summary', async () => {
    const fetchMock = stubFetch()
    vi.stubGlobal('fetch', fetchMock)

    const w = mount(NotificationBroadcastView, { global: { stubs } })
    await flushPromises()

    // Title and summary both start empty -- the send button must be disabled from the start.
    const sendButton = w.findAll('button').at(-1)
    expect(sendButton?.attributes('disabled')).toBeDefined()

    // Filling only the title still leaves summary empty: still refused.
    const inputs = w.findAll('input, textarea')
    await inputs[0].setValue('A title')
    await flushPromises()
    const stillDisabled = w.findAll('button').at(-1)
    expect(stillDisabled?.attributes('disabled')).toBeDefined()

    await stillDisabled?.trigger('click')
    await flushPromises()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('sends the audience and body the form holds', async () => {
    const fetchMock = stubFetch()
    vi.stubGlobal('fetch', fetchMock)

    const w = mount(NotificationBroadcastView, { global: { stubs } })
    await flushPromises()

    // Pick the "role" audience option, then fill role/title/summary and toggle Teams on.
    await w.find('.radio-item[data-value="role"]').trigger('click')
    await w.find('.role-select').setValue('DE Developer')

    const [titleInput, summaryInput] = w.findAll('input, textarea')
    await titleInput.setValue('Maintenance window')
    await summaryInput.setValue('The workbench will be briefly unavailable tonight.')
    await w.find('input[type="checkbox"]').setValue(true)

    await w.findAll('button').at(-1)?.trigger('click')
    await flushPromises()

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/notifications/broadcast',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer demo-admin' }),
      }),
    )
    const [, init] = fetchMock.mock.calls[0]
    const body = JSON.parse((init as RequestInit).body as string)
    expect(body).toMatchObject({
      audience: { kind: 'role', role: 'DE Developer' },
      title: 'Maintenance window',
      summary: 'The workbench will be briefly unavailable tonight.',
      channels: ['inbox', 'teams'],
    })
  })

  it('asks for confirmation naming the audience, and sends nothing when it is declined', async () => {
    const fetchMock = stubFetch()
    vi.stubGlobal('fetch', fetchMock)
    confirm.mockRejectedValue('cancel')

    const w = mount(NotificationBroadcastView, { global: { stubs } })
    await w.find('.radio-item[data-value="role"]').trigger('click')
    await w.find('.role-select').setValue('Viewer')
    const [titleInput, summaryInput] = w.findAll('input, textarea')
    await titleInput.setValue('Maintenance')
    await summaryInput.setValue('Tonight.')
    await w.findAll('button').at(-1)?.trigger('click')
    await flushPromises()

    expect(confirm).toHaveBeenCalledTimes(1)
    expect(confirm.mock.calls[0][0]).toContain('notification.broadcast.roleViewer')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('shows one success alert without the dedupe key', async () => {
    vi.stubGlobal('fetch', stubFetch())

    const w = mount(NotificationBroadcastView, { global: { stubs } })
    const [titleInput, summaryInput] = w.findAll('input, textarea')
    await titleInput.setValue('Maintenance')
    await summaryInput.setValue('Tonight.')
    await w.findAll('button').at(-1)?.trigger('click')
    await flushPromises()

    const alerts = w.findAll('.alert[data-type="success"]')
    expect(alerts).toHaveLength(1)
    expect(alerts[0].text()).toContain('notification.broadcast.queued 3')
    expect(w.text()).not.toContain('announcement.broadcast:abc')
  })
})
