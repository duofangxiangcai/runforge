import { beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, type ComponentPublicInstance } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

const { t, queryLogs, logHits, logUsers, push, replace } = vi.hoisted(() => ({
  t: (k: string) => k,
  queryLogs: vi.fn(),
  logHits: vi.fn(),
  logUsers: vi.fn(),
  push: vi.fn(),
  replace: vi.fn(),
}))

vi.mock('@/i18n/composable', () => ({ useI18n: () => ({ t, locale: 'en' }) }))
vi.mock('vue-router', () => ({
  useRoute: () => ({ query: {} }),
  useRouter: () => ({ push, replace }),
}))
vi.mock('@/logs/provider', () => ({ queryLogs, logHits, logUsers }))

import LogsView from './LogsView.vue'

const line = (over: Record<string, unknown> = {}) => ({
  time: '2026-10-22T10:00:00.000Z',
  level: 'info',
  msg: 'hello',
  reqId: 'req-1',
  user: 'alice',
  raw: { msg: 'hello' },
  ...over,
})

// The table stand-in renders the cell slots and forwards row-click like the real one.
const WorkTable = defineComponent({
  props: { data: { type: Array, default: () => [] }, columns: { type: Array, default: () => [] } },
  setup(props, { slots }) {
    return () =>
      h(
        'div',
        (props.data as ReturnType<typeof line>[]).map((row) =>
          h('div', { class: 'row' }, [slots.reqId?.({ row }), slots.actions?.({ row })]),
        ),
      )
  },
})
const ElInput = {
  props: { modelValue: { type: String, default: '' } },
  emits: ['update:modelValue', 'change'],
  template:
    '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" @change="$emit(\'change\')" />',
}
const ElButton = { template: '<button><slot /></button>' }
const ElSelect = { emits: ['update:modelValue'], template: '<div />' }
const stubs = {
  AppPage: { template: '<div><slot name="header" /><slot /></div>' },
  ElCard: { template: '<div><slot /></div>' },
  ElFormItem: { template: '<div><slot /></div>' },
  ElDialog: { template: '<div><slot /></div>' },
  WorkTable,
  ElInput,
  ElButton,
  ElSelect,
  PageHeader: true,
  LoadErrorAlert: { props: ['detail'], template: '<div class="lea">{{ detail }}</div>' },
}

async function mountView() {
  const w = mount(LogsView, { global: { stubs, mocks: { $t: t } } })
  await flushPromises()
  return w
}

const lastQuery = () => queryLogs.mock.calls.at(-1)![0]

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  queryLogs.mockResolvedValue({ lines: [line()], nextCursor: null })
  logUsers.mockResolvedValue([{ username: 'alice', name: 'Alice A' }])
  logHits.mockResolvedValue({ buckets: [{ time: '2026-10-22T10:00:00.000Z', count: 3 }] })
})

describe('LogsView', () => {
  it('loads the last hour on mount', async () => {
    await mountView()
    const f = queryLogs.mock.calls[0][0]
    expect(Date.parse(f.to) - Date.parse(f.from)).toBe(3600e3)
    expect(logHits).toHaveBeenCalledTimes(1)
    expect(logHits.mock.calls[0][0].from).toBe(f.from)
  })

  it('queries with a chosen level and typed text', async () => {
    const w = await mountView()
    w.findComponent<ComponentPublicInstance>('[data-test="levels"]').vm.$emit('update:modelValue', [
      'error',
    ])
    await flushPromises()
    expect(lastQuery().levels).toEqual(['error'])
    await w.find('[data-test="text"]').setValue('boom')
    await w.find('[data-test="text"]').trigger('change')
    await flushPromises()
    expect(lastQuery()).toMatchObject({ levels: ['error'], text: 'boom' })
  })

  it('shows all lines of a request: only reqId, 7 days centred on the clicked line', async () => {
    const w = await mountView()
    await w.find('[data-test="text"]').setValue('boom')
    w.findComponent<ComponentPublicInstance>('[data-test="levels"]').vm.$emit('update:modelValue', [
      'error',
    ])
    await flushPromises()
    await w.find('[data-test="req-link"]').trigger('click')
    await flushPromises()
    const f = lastQuery()
    expect(f.reqId).toBe('req-1')
    expect(f.text).toBeUndefined()
    expect(f.levels).toBeUndefined()
    const at = Date.parse(line().time)
    expect(Date.parse(f.from)).toBe(at - 3.5 * 24 * 3600e3)
    expect(Date.parse(f.to)).toBe(at + 3.5 * 24 * 3600e3)
  })

  it('shows all lines of a run from the detail, centred on that line', async () => {
    const time = '2026-09-01T12:00:00.000Z'
    queryLogs.mockResolvedValue({ lines: [line({ runId: '41', time })], nextCursor: null })
    const w = await mountView()
    await w.find('[data-test="open-detail"]').trigger('click')
    await w.find('[data-test="all-run"]').trigger('click')
    await flushPromises()
    const f = lastQuery()
    expect(f).toMatchObject({ runId: '41' })
    expect(f.reqId).toBeUndefined()
    expect(Date.parse(f.from)).toBe(Date.parse(time) - 3.5 * 24 * 3600e3)
    expect(Date.parse(f.to)).toBe(Date.parse(time) + 3.5 * 24 * 3600e3)
  })

  it('shows the resolved user of each line in its own column', async () => {
    const w = await mountView()
    const columns = w.findComponent(WorkTable).props('columns') as { prop: string }[]
    expect(columns.map((c) => c.prop)).toContain('user')
    expect((w.findComponent(WorkTable).props('data') as { user: string }[])[0].user).toBe('alice')
  })

  it('opens the run in Activity', async () => {
    queryLogs.mockResolvedValue({ lines: [line({ runId: '41' })], nextCursor: null })
    const w = await mountView()
    await w.find('[data-test="open-detail"]').trigger('click')
    await w.find('[data-test="open-activity"]').trigger('click')
    expect(push).toHaveBeenCalledWith({ path: '/activity', query: { runId: '41' } })
  })

  it('loads more with the next cursor', async () => {
    queryLogs.mockResolvedValueOnce({ lines: [line()], nextCursor: 'c1' })
    const w = await mountView()
    await w.find('[data-test="load-more"]').trigger('click')
    await flushPromises()
    expect(lastQuery().cursor).toBe('c1')
    expect(w.findAll('.row')).toHaveLength(2)
  })

  it('sends the username chosen in the picker', async () => {
    const w = await mountView()
    w.findComponent<ComponentPublicInstance>('[data-test="username"]').vm.$emit(
      'update:modelValue',
      'alice',
    )
    await flushPromises()
    expect(lastQuery().username).toBe('alice')
  })

  it('keeps the first window for load more when the clock moves', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      queryLogs.mockResolvedValueOnce({ lines: [line()], nextCursor: 'c1' })
      const w = await mountView()
      const first = queryLogs.mock.calls[0][0]
      vi.setSystemTime(Date.now() + 600e3)
      await w.find('[data-test="load-more"]').trigger('click')
      await flushPromises()
      expect(lastQuery()).toMatchObject({ from: first.from, to: first.to, cursor: 'c1' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows a provider error and keeps the filters', async () => {
    const w = await mountView()
    await w.find('[data-test="text"]').setValue('boom')
    queryLogs.mockRejectedValueOnce(new Error('VictoriaLogs unreachable'))
    await w.find('[data-test="text"]').trigger('change')
    await flushPromises()
    expect(w.find('.lea').text()).toContain('VictoriaLogs unreachable')
    expect((w.find('[data-test="text"]').element as HTMLInputElement).value).toBe('boom')
  })
})
