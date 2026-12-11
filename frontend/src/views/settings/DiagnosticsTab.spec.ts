import { describe, expect, it, vi, beforeEach } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { DiagnosticsReport } from '@/diagnostics/contract'

const message = vi.hoisted(() => ({ error: vi.fn() }))
vi.mock('element-plus', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    ElMessage: message,
  }
})
vi.mock('@/i18n/composable', () => ({
  useI18n: () => ({ t: (k: string) => k, locale: 'en' }),
}))

const service = vi.hoisted(() => ({ run: vi.fn() }))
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
      '<div><div v-for="r in data" :key="r.id"><template v-for="c in COLS" :key="c"><slot :name="c" :row="r" /></template>{{ r.reason }} {{ r.hint }}</div></div>',
  },
}

const report: DiagnosticsReport = {
  ranAt: '2026-11-02T08:00:00Z',
  role: 'api',
  backendCommit: null,
  backendVersion: null,
  checks: [
    { id: 'a.ok', category: 'runtime', label: 'A ok', status: 'ok' },
    { id: 'a.skip', category: 'runtime', label: 'A skip', status: 'not-configured' },
    { id: 'a.warn', category: 'runtime', label: 'A warn', status: 'warn', hint: 'look here' },
    {
      id: 'a.fail',
      category: 'runtime',
      label: 'A fail',
      status: 'fail',
      latencyMs: 120,
      reason: 'boom',
    },
    { id: 'd.ok', category: 'database', label: 'D ok', status: 'ok' },
  ],
}

const mountTab = async () => {
  const DiagnosticsTab = (await import('./DiagnosticsTab.vue')).default
  return mount(DiagnosticsTab, { global: { stubs } })
}

describe('DiagnosticsTab', () => {
  beforeEach(() => {
    service.run.mockReset()
  })

  it('requests nothing on mount and shows the empty hint', async () => {
    const w = await mountTab()
    await flushPromises()
    expect(service.run).not.toHaveBeenCalled()
    expect(w.find('[data-test="diagnostics-empty"]').exists()).toBe(true)
  })

  it('runs with the build commit and shows loading until it resolves', async () => {
    let resolve!: (r: DiagnosticsReport) => void
    service.run.mockReturnValue(new Promise((r) => (resolve = r)))
    const w = await mountTab()
    await w.find('[data-test="diagnostics-run"]').trigger('click')
    expect(service.run).toHaveBeenCalledWith('')
    expect(w.find('[data-test="diagnostics-run"]').attributes('data-loading')).toBe('true')
    resolve(report)
    await flushPromises()
    expect(w.find('[data-test="diagnostics-run"]').attributes('data-loading')).toBe('false')
  })

  it('groups by category and orders fail, warn, ok, not-configured inside a group', async () => {
    service.run.mockResolvedValue(report)
    const w = await mountTab()
    await w.find('[data-test="diagnostics-run"]').trigger('click')
    await flushPromises()
    const ids = w
      .findAll('[data-test^="diag-row-"]')
      .map((n) => n.attributes('data-test')?.replace('diag-row-', ''))
    expect(ids).toEqual(['d.ok', 'a.fail', 'a.warn', 'a.ok', 'a.skip'])
    expect(w.text()).toContain('diagnostics.category.database')
    expect(w.text()).toContain('boom')
  })

  it('shows the summary counts and the version line', async () => {
    service.run.mockResolvedValue(report)
    const w = await mountTab()
    await w.find('[data-test="diagnostics-run"]').trigger('click')
    await flushPromises()
    const summary = w.find('[data-test="diagnostics-summary"]').text()
    expect(summary).toContain('diagnostics.status.ok 2')
    expect(summary).toContain('diagnostics.status.warn 1')
    expect(summary).toContain('diagnostics.status.fail 1')
    expect(summary).toContain('diagnostics.status.not-configured 1')
    const version = w.find('[data-test="diagnostics-version"]').text()
    expect(version).toContain('diagnostics.unknown')
    expect(version).toContain('api')
    expect(version).toContain(report.ranAt)
  })

  it('copies the report text to the clipboard', async () => {
    service.run.mockResolvedValue(report)
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const w = await mountTab()
    await w.find('[data-test="diagnostics-run"]').trigger('click')
    await flushPromises()
    await w.find('[data-test="diagnostics-copy"]').trigger('click')
    const { reportText } = await import('@/diagnostics/fetchProvider')
    expect(writeText).toHaveBeenCalledWith(reportText(report, ''))
  })

  it('reports a copy failure where the Clipboard API is missing and resets on re-run', async () => {
    service.run.mockResolvedValue(report)
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })
    const w = await mountTab()
    await w.find('[data-test="diagnostics-run"]').trigger('click')
    await flushPromises()
    await w.find('[data-test="diagnostics-copy"]').trigger('click')
    await flushPromises()
    expect(message.error).toHaveBeenCalledWith('diagnostics.copyFailed')
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    await w.find('[data-test="diagnostics-copy"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-test="diagnostics-copy"]').text()).toBe('diagnostics.copied')
    await w.find('[data-test="diagnostics-run"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-test="diagnostics-copy"]').text()).toBe('diagnostics.copy')
  })

  it('shows a load error when the run is rejected', async () => {
    service.run.mockRejectedValue(new Error('nope'))
    const w = await mountTab()
    await w.find('[data-test="diagnostics-run"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-test="load-error-detail"]').text()).toBe('nope')
  })

  it('lets a second run supersede the first', async () => {
    let first!: (r: DiagnosticsReport) => void
    service.run
      .mockReturnValueOnce(new Promise((r) => (first = r)))
      .mockResolvedValueOnce({ ...report, checks: [report.checks[4]] })
    const w = await mountTab()
    await w.find('[data-test="diagnostics-run"]').trigger('click')
    await w.find('[data-test="diagnostics-run"]').trigger('click')
    await flushPromises()
    first(report)
    await flushPromises()
    expect(w.findAll('[data-test^="diag-row-"]')).toHaveLength(1)
    expect(w.find('[data-test="diagnostics-run"]').attributes('data-loading')).toBe('false')
  })

  it('opens the investigator, and a row question starts it with the row id and reason', async () => {
    service.run.mockResolvedValue(report)
    const DiagnosticsTab = (await import('./DiagnosticsTab.vue')).default
    const DiagnosticsTable = (await import('./DiagnosticsTable.vue')).default
    const EnvPanel = {
      props: ['initialQuestion'],
      template: '<p data-test="env-stub">{{ initialQuestion }}</p>',
    }
    const w = mount(DiagnosticsTab, {
      global: { stubs: { ...stubs, EnvInvestigatorPanel: EnvPanel } },
    })
    expect(w.find('[data-test="env-stub"]').exists()).toBe(false)
    await w.find('[data-test="diagnostics-investigate"]').trigger('click')
    expect(w.find('[data-test="env-stub"]').text()).toBe('')
    await w.find('[data-test="diagnostics-run"]').trigger('click')
    await flushPromises()
    w.findComponent(DiagnosticsTable).vm.$emit('ask', report.checks[3])
    await flushPromises()
    expect(w.find('[data-test="env-stub"]').text()).toBe('a.fail: boom')
  })
})
