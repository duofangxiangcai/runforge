import { describe, expect, it, vi, beforeEach } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { AccessReport } from '@/diagnostics/contract'

vi.mock('@/i18n/composable', () => ({ useI18n: () => ({ t: (k: string) => k, locale: 'en' }) }))

const service = vi.hoisted(() => ({ runMine: vi.fn() }))
vi.mock('@/diagnostics/fetchProvider', async (orig) => ({
  ...(await orig<typeof import('@/diagnostics/fetchProvider')>()),
  diagnosticsService: service,
}))

const Slotted = { template: '<div><slot /></div>' }
const COLS = ['status', 'component', 'latency']
const stubs = {
  ElAlert: Slotted,
  AppIcon: true,
  ElTag: Slotted,
  ElButton: {
    props: ['loading'],
    emits: ['click'],
    template:
      '<button :data-loading="String(!!loading)" @click="$emit(\'click\')"><slot /></button>',
  },
  WorkTable: {
    props: ['data', 'columns'],
    setup: () => ({ COLS }),
    template:
      '<div><div v-for="r in data" :key="r.id"><template v-for="c in COLS" :key="c"><slot :name="c" :row="r" /></template>{{ r.reason }}</div></div>',
  },
}

const report: AccessReport = {
  ranAt: '2026-11-02T08:00:00Z',
  checks: [
    { id: 'me.account', category: 'access', label: 'Your account', status: 'ok' },
    {
      id: 'me.erpnext.credential',
      category: 'access',
      label: 'ERPNext credential',
      status: 'fail',
      reason: 'no usable credential',
    },
  ],
}

const mountSection = async () => {
  const MyAccessSection = (await import('./MyAccessSection.vue')).default
  return mount(MyAccessSection, { global: { stubs } })
}

describe('MyAccessSection', () => {
  beforeEach(() => {
    service.runMine.mockReset()
  })

  it('runs nothing on mount', async () => {
    const w = await mountSection()
    await flushPromises()
    expect(service.runMine).not.toHaveBeenCalled()
    expect(w.find('[data-test="my-access-empty"]').exists()).toBe(true)
  })

  it('renders one row per check with the status as text', async () => {
    service.runMine.mockResolvedValue(report)
    const w = await mountSection()
    await w.find('[data-test="my-access-run"]').trigger('click')
    await flushPromises()
    expect(service.runMine).toHaveBeenCalledTimes(1)
    expect(w.find('[data-test="diag-row-me.account"]').text()).toBe('Your account')
    expect(w.find('[data-test="diag-row-me.erpnext.credential"]').exists()).toBe(true)
    expect(w.text()).toContain('diagnostics.status.fail')
    expect(w.text()).toContain('no usable credential')
    expect(w.text()).toContain('diagnostics.category.access')
  })

  it('shows the load error alert when the call fails', async () => {
    service.runMine.mockRejectedValue(new Error('boom'))
    const w = await mountSection()
    await w.find('[data-test="my-access-run"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-test="load-error-detail"]').text()).toBe('boom')
  })

  it('ignores a second click while a run is in flight', async () => {
    let resolve!: (r: AccessReport) => void
    service.runMine.mockReturnValue(new Promise((r) => (resolve = r)))
    const w = await mountSection()
    const btn = w.find('[data-test="my-access-run"]')
    await btn.trigger('click')
    await btn.trigger('click')
    expect(service.runMine).toHaveBeenCalledTimes(1)
    resolve(report)
    await flushPromises()
    expect(w.find('[data-test="diag-row-me.account"]').exists()).toBe(true)
  })

  it('opens the investigator panel from Investigate and closes it again', async () => {
    const EnvPanel = { template: '<p data-test="env-stub" />' }
    const MyAccessSection = (await import('./MyAccessSection.vue')).default
    const w = mount(MyAccessSection, {
      global: { stubs: { ...stubs, EnvInvestigatorPanel: EnvPanel } },
    })
    expect(w.find('[data-test="env-stub"]').exists()).toBe(false)
    const toggle = w.find('[data-test="my-access-investigate"]')
    await toggle.trigger('click')
    expect(w.find('[data-test="env-stub"]').exists()).toBe(true)
    expect(toggle.text()).toBe('common.close')
    await toggle.trigger('click')
    expect(w.find('[data-test="env-stub"]').exists()).toBe(false)
    expect(toggle.text()).toBe('envInvestigator.investigate')
  })
})
