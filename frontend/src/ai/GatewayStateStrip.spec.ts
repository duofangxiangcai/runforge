// Element Plus is stubbed where jsdom cannot parse its CSS.
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { mount, flushPromises } from '@vue/test-utils'

const { api } = vi.hoisted(() => ({ api: { state: vi.fn(), takeOverLock: vi.fn() } }))

vi.mock('@/ai/aiProviderApi', () => ({ createAiProviderApi: () => api }))
vi.mock('@/agent/runStatus', () => ({ demoToken: () => 't' }))
vi.mock('element-plus', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    ElMessage: Object.assign(vi.fn(), {
      success: vi.fn(),
      error: vi.fn(),
      warning: vi.fn(),
      info: vi.fn(),
    }),
    ElMessageBox: { confirm: vi.fn(), alert: vi.fn(), prompt: vi.fn() },
  }
})
vi.mock('@/i18n/composable', () => ({
  useI18n: () => ({
    t: (k: string, p?: Record<string, unknown>) => (p ? `${k} ${JSON.stringify(p)}` : k),
    locale: 'en',
    setLocale: vi.fn(),
  }),
}))

import { ElMessage, ElMessageBox } from 'element-plus'
import { ApiError } from '@/api'
import GatewayStateStrip from './GatewayStateStrip.vue'
import type { GatewayStateView } from './types'

const NOW = Date.parse('2026-10-28T12:00:00Z')
const quiet: GatewayStateView = {
  instance: { holder: true, lock: null },
  shuttingDown: false,
  verification: { mode: false, lock: null },
  tokenSecretMissing: false,
  invalidTokensLastHour: 0,
  unknownBodyFields: 0,
  importedAt: '2026-10-27T00:00:00Z',
  blocked: [],
  budgets: [],
  today: { spentUsd: 1.5, incomplete: false },
  unassignedUsed: [],
  unpricedPaidRoutes: [],
  cloudMarkedFree: [],
  envRoutedPurposes: 0,
  unwrittenRefusals: 0,
  readiness: { inFlight: {}, runningAttempts: 0, ready: true },
}
const loud: GatewayStateView = {
  ...quiet,
  shuttingDown: true,
  verification: { mode: true, lock: 'env' },
  tokenSecretMissing: true,
  invalidTokensLastHour: 4,
  unknownBodyFields: 2,
  importedAt: null,
  blocked: [{ providerId: 'oa', reason: 'auth-failed' }],
  budgets: [
    {
      key: 'day:x',
      scope: 'day',
      spentTokens: 90,
      reservedTokens: 0,
      spentUsd: 0,
      reservedUsd: 0,
      limitTokens: 100,
      warnPct: 80,
    },
    {
      key: 'day:y',
      scope: 'day',
      spentTokens: 10,
      reservedTokens: 0,
      spentUsd: 0,
      reservedUsd: 0,
      limitTokens: 100,
      warnPct: 80,
    },
  ],
  today: { spentUsd: 2.25, incomplete: true },
  unassignedUsed: ['mr-review'],
  unpricedPaidRoutes: [{ routeId: 'a', providerId: 'oa', modelId: 'm' }],
  cloudMarkedFree: ['oa'],
  envRoutedPurposes: 3,
  unwrittenRefusals: 1,
  readiness: { inFlight: { oa: 2 }, runningAttempts: 1, ready: false },
}
const withLock = (ageS: number): GatewayStateView => ({
  ...quiet,
  instance: {
    holder: false,
    lock: {
      hostPid: 'h1:77',
      backendPid: 4242,
      heartbeatAt: new Date(NOW - ageS * 1000).toISOString(),
    },
  },
})

const stubs = {
  ElAlert: { template: '<div class="alert"><slot /></div>' },
  ElButton: {
    props: ['disabled'],
    emits: ['click'],
    template: '<button :disabled="disabled" @click="$emit(\'click\')"><slot /></button>',
  },
}
const tr = (k: string, p?: Record<string, unknown>) => (p ? `${k} ${JSON.stringify(p)}` : k)

async function mountStrip(state: GatewayStateView) {
  api.state.mockResolvedValue(state)
  const w = mount(GatewayStateStrip, { global: { stubs: stubs, mocks: { $t: tr } } })
  await flushPromises()
  return w
}
const has = (w: Awaited<ReturnType<typeof mountStrip>>, key: string) =>
  w.find(`[data-test="state-${key}"]`).exists()

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
})
afterEach(() => vi.useRealTimers())

describe('GatewayStateStrip', () => {
  it('renders every state line from a loud fixture', async () => {
    const w = await mountStrip(loud)
    for (const key of [
      'shutting-down',
      'secret-missing',
      'import-pending',
      'blocked:oa',
      'budget:day:x',
      'unassigned',
      'today',
      'unpriced',
      'cloud-free',
      'verification',
      'invalid-tokens',
      'unknown-fields',
      'env-routed',
      'unwritten',
      'readiness',
    ])
      expect(has(w, key), key).toBe(true)
    expect(has(w, 'budget:day:y')).toBe(false)
    expect(w.get('[data-test="state-verification"]').text()).toContain('"source":"env"')
    expect(w.get('[data-test="state-today"]').text()).toContain('todayIncomplete')
    expect(w.get('[data-test="state-readiness"]').text()).toContain('notReady')
  })

  it('shows none of the conditional lines on a quiet state; readiness is green', async () => {
    const w = await mountStrip(quiet)
    for (const key of [
      'secret-missing',
      'import-pending',
      'unassigned',
      'unpriced',
      'verification',
      'invalid-tokens',
      'env-routed',
      'secondary',
    ])
      expect(has(w, key), key).toBe(false)
    expect(w.get('[data-test="state-today"]').text()).not.toContain('Incomplete')
    expect(w.get('[data-test="state-readiness"]').text()).toContain('aiProviders.state.ready')
    expect(w.get('[data-test="state-readiness"]').text()).not.toContain('notReady')
  })

  it('is not ready while either count is non-zero or the running count is unknown', async () => {
    const cases: GatewayStateView['readiness'][] = [
      { inFlight: { a: 1 }, runningAttempts: 0, ready: false },
      { inFlight: {}, runningAttempts: 2, ready: false },
      { inFlight: {}, runningAttempts: null, ready: false },
    ]
    for (const readiness of cases) {
      const w = await mountStrip({ ...quiet, readiness })
      expect(w.get('[data-test="state-readiness"]').text()).toContain('notReady')
    }
  })

  it('disables the takeover while the holder is alive and says how long ago it was seen', async () => {
    const w = await mountStrip(withLock(5))
    expect(w.get('[data-test="takeover"]').attributes('disabled')).toBeDefined()
    expect(w.get('[data-test="state-holder-alive"]').text()).toContain('"s":5')
    await w.get('[data-test="takeover"]').trigger('click')
    expect(ElMessageBox.confirm).not.toHaveBeenCalled()
    expect(api.takeOverLock).not.toHaveBeenCalled()
  })

  it('confirms naming the holder before taking over a stale lock, and stops on cancel', async () => {
    const w = await mountStrip(withLock(90))
    const btn = w.get('[data-test="takeover"]')
    expect(btn.attributes('disabled')).toBeUndefined()
    expect(w.find('[data-test="state-holder-alive"]').exists()).toBe(false)
    vi.mocked(ElMessageBox.confirm).mockRejectedValueOnce('cancel')
    await btn.trigger('click')
    await flushPromises()
    const msg = vi.mocked(ElMessageBox.confirm).mock.calls[0]![0] as string
    expect(msg).toContain('h1:77')
    expect(msg).toContain('4242')
    expect(msg).toContain(new Date(NOW - 90_000).toISOString())
    expect(api.takeOverLock).not.toHaveBeenCalled()
  })

  it('takes over after the confirm and reloads the state', async () => {
    const w = await mountStrip(withLock(90))
    vi.mocked(ElMessageBox.confirm).mockResolvedValueOnce('confirm' as never)
    api.takeOverLock.mockResolvedValue({ result: 'taken' })
    api.state.mockClear()
    await w.get('[data-test="takeover"]').trigger('click')
    await flushPromises()
    expect(api.takeOverLock).toHaveBeenCalledTimes(1)
    expect(api.state).toHaveBeenCalled()
    expect(ElMessage.success).toHaveBeenCalled()
  })

  it("shows the backend's refusal reason when the takeover is refused", async () => {
    const w = await mountStrip(withLock(90))
    vi.mocked(ElMessageBox.confirm).mockResolvedValueOnce('confirm' as never)
    api.takeOverLock.mockRejectedValue(
      new ApiError({
        kind: 'http',
        status: 409,
        message: 'the lock holder is alive; nothing was taken over',
      } as never),
    )
    await w.get('[data-test="takeover"]').trigger('click')
    await flushPromises()
    expect(ElMessage.error).toHaveBeenCalledWith(
      expect.stringContaining('the lock holder is alive; nothing was taken over'),
    )
  })

  it('shows a failed state load without dropping the last state, and stops polling on unmount', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    const w = await mountStrip(quiet)
    api.state.mockRejectedValue(new Error('HTTP 500'))
    await vi.advanceTimersByTimeAsync(5000)
    await flushPromises()
    expect(has(w, 'error')).toBe(true)
    expect(has(w, 'today')).toBe(true)
    w.unmount()
    api.state.mockClear()
    await vi.advanceTimersByTimeAsync(20000)
    expect(api.state).not.toHaveBeenCalled()
  })
})
