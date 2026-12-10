// Element Plus is stubbed where jsdom cannot parse its CSS. The select stub is a native <select>,
// so "choosing an option" is one change event.
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { mount, flushPromises } from '@vue/test-utils'

const { api } = vi.hoisted(() => ({
  api: {
    list: vi.fn(),
    routes: vi.fn(),
    state: vi.fn(),
    prices: vi.fn(),
    setRoute: vi.fn(),
    undoRoute: vi.fn(),
    clearRoute: vi.fn(),
    setGroupRoute: vi.fn(),
  },
}))

vi.mock('element-plus', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    ElMessage: Object.assign(vi.fn(), {
      success: vi.fn(() => ({ close: vi.fn() })),
      error: vi.fn(),
      warning: vi.fn(),
      info: vi.fn(),
    }),
    ElMessageBox: { confirm: vi.fn(), alert: vi.fn(), prompt: vi.fn() },
  }
})
vi.mock('@/ai/aiProviderApi', () => ({ createAiProviderApi: () => api }))
vi.mock('@/agent/runStatus', () => ({ demoToken: () => 't' }))
vi.mock('@/i18n/composable', () => ({
  useI18n: () => ({
    t: (k: string, p?: Record<string, string>) => (p ? `${k} ${JSON.stringify(p)}` : k),
  }),
  ElMessage: Object.assign(vi.fn(), {
    success: vi.fn(() => ({ close: vi.fn() })),
    error: vi.fn(),
  }),
  ElMessageBox: { confirm: vi.fn() },
}))

import { ElMessage, ElMessageBox } from 'element-plus'
import { ApiError } from '@/api'
import RoutesTab from './RoutesTab.vue'
import type { AiProviderView, GatewayRouteView } from './types'

const provider = (over: Partial<AiProviderView>): AiProviderView =>
  ({
    id: 'oa',
    displayName: 'OA',
    providerType: 'openai',
    location: 'cloud',
    status: 'enabled',
    builtin: false,
    authKind: 'bearer',
    models: [{ modelId: 'm1', displayName: 'M1', enabled: true }],
    tags: [],
    credentialSet: true,
    ...over,
  }) as AiProviderView

const base = { readOnly: false, own: null, inheritedFrom: null, route: null, state: 'ok' }
const rows: GatewayRouteView[] = [
  { ...base, id: '*', kind: 'default', labelKey: 'ai.route.default', state: 'not configured' },
  {
    ...base,
    id: 'group:backend-text',
    kind: 'group',
    labelKey: 'ai.group.backend-text',
    group: 'backend-text',
    own: {
      providerId: 'oa',
      modelId: 'm1',
      prevProviderId: 'oa',
      prevModelId: 'm0',
      imported: true,
    },
    route: { providerId: 'oa', modelId: 'm1' },
  },
  {
    ...base,
    id: 'kb-answer',
    kind: 'purpose',
    labelKey: 'ai.purpose.kb-answer',
    group: 'backend-text',
    wire: 'text',
    tools: false,
    inheritedFrom: 'group:backend-text',
    route: { providerId: 'oa', modelId: 'm1' },
  },
  {
    ...base,
    id: 'mr-review',
    kind: 'purpose',
    labelKey: 'ai.purpose.mr-review',
    wire: 'text',
    tools: false,
    inheritedFrom: '*',
    route: { providerId: 'oa', modelId: 'm1' },
  },
  {
    ...base,
    id: 'attempt-agent:opencode',
    kind: 'purpose',
    labelKey: 'ai.purpose.attempt-agent:opencode',
    wire: 'openai',
    tools: true,
    own: {
      providerId: 'oa',
      modelId: 'm1',
      prevProviderId: null,
      prevModelId: null,
      imported: false,
    },
    route: { providerId: 'oa', modelId: 'm1' },
    state: 'refused: wire-mismatch',
    detail: 'needs tools; oa has none',
  },
  {
    ...base,
    id: 'eval-judge',
    kind: 'purpose',
    labelKey: 'ai.purpose.eval-judge',
    readOnly: true,
    state: 'routed by environment',
    envRoute: 'env/judge-model',
  },
]

const tr = (k: string, p?: Record<string, string>) => (p ? `${k} ${JSON.stringify(p)}` : k)

const stubs = {
  ElOption: {
    props: ['label', 'value', 'disabled'],
    template: '<option :value="value" :disabled="disabled">{{ label ?? value }}</option>',
  },
  WorkTable: {
    props: ['data'],
    template: `<div><div v-for="r in data" :key="r.id" class="row" :data-id="r.id">
      <slot name="label" :row="r" /><slot name="route" :row="r" />
      <slot name="state" :row="r" /><slot name="actions" :row="r" /></div></div>`,
  },
  ElSelect: {
    props: ['modelValue', 'options', 'placeholder', 'disabled'],
    emits: ['update:modelValue'],
    template: `<select :disabled="disabled" :data-placeholder="placeholder"
      @change="$emit('update:modelValue', $event.target.value)">
      <option v-for="o in options" :key="o.value" :value="o.value" :disabled="o.disabled">{{ o.label }}</option>
      <slot />
    </select>`,
  },
  ElTag: { props: ['type'], template: '<span class="tag" :data-type="type"><slot /></span>' },
  ElButton: {
    emits: ['click'],
    template: '<button @click="$emit(\'click\')"><slot /></button>',
  },
}

async function mountTab(
  list: AiProviderView[] = [provider({})],
  prices: unknown[] = [],
  routeRows: GatewayRouteView[] = rows,
) {
  api.list.mockResolvedValue(list)
  api.routes.mockResolvedValue(routeRows)
  api.state.mockResolvedValue({ budgets: [] })
  api.prices.mockResolvedValue(prices)
  const w = mount(RoutesTab, { global: { stubs: stubs, mocks: { $t: tr } } })
  await flushPromises()
  return w
}
const rowOf = (w: Awaited<ReturnType<typeof mountTab>>, id: string) => w.get(`[data-id="${id}"]`)
async function choose(w: Awaited<ReturnType<typeof mountTab>>, id: string, value: string) {
  const sel = rowOf(w, id).get('select')
  await sel.setValue(value)
  await flushPromises()
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  api.setRoute.mockResolvedValue({})
  api.undoRoute.mockResolvedValue(null)
  api.clearRoute.mockResolvedValue({ cleared: 'x' })
  api.setGroupRoute.mockResolvedValue({ before: null, after: null, kept: [] })
})

describe('RoutesTab', () => {
  it('has one select per routable row and none for an env-routed row', async () => {
    const w = await mountTab()
    expect(w.findAll('select')).toHaveLength(5)
    expect(rowOf(w, 'eval-judge').find('select').exists()).toBe(false)
    expect(rowOf(w, 'eval-judge').text()).toContain('env/judge-model')
    expect(rowOf(w, 'eval-judge').text()).toContain('aiProviders.routes.envRouted')
  })

  it('lists only enabled models and disables incompatible ones with the reason', async () => {
    const w = await mountTab([
      provider({}),
      provider({ id: 'cl', displayName: 'CL', providerType: 'claude' }),
      provider({ id: 'off', displayName: 'Off', status: 'disabled' }),
      provider({
        id: 'nt',
        displayName: 'NT',
        toolsSupported: false,
        models: [
          { modelId: 'on', displayName: 'On', enabled: true },
          { modelId: 'off', displayName: 'Off', enabled: false },
        ],
      }),
    ])
    const opts = rowOf(w, 'attempt-agent:opencode').findAll('option')
    const by = (text: string) => opts.find((o) => o.text().includes(text))
    expect(by('OA · M1')?.attributes('disabled')).toBeUndefined()
    expect(by('CL · M1')?.attributes('disabled')).toBeDefined()
    expect(by('CL · M1')?.text()).toContain('aiProviders.routes.otherWire')
    expect(by('NT · On')?.text()).toContain('aiProviders.routes.needsTools')
    expect(opts.some((o) => o.text().includes('Off'))).toBe(false)
    // A text purpose takes either wire.
    expect(
      rowOf(w, 'kb-answer')
        .findAll('option')
        .every((o) => o.attributes('disabled') === undefined || o.text().includes('needsTools')),
    ).toBe(true)
  })

  it('shows what each row inherits or lacks', async () => {
    const w = await mountTab()
    expect(rowOf(w, '*').text()).toContain('aiProviders.routes.notConfigured')
    expect(rowOf(w, 'kb-answer').text()).toContain('inheritsGroup')
    expect(rowOf(w, 'kb-answer').text()).toContain('backend-text')
    expect(rowOf(w, 'mr-review').text()).toContain('aiProviders.routes.inheritsDefault')
    expect(rowOf(w, 'attempt-agent:opencode').text()).toContain('refused: wire-mismatch')
    expect(rowOf(w, 'attempt-agent:opencode').text()).toContain('needs tools; oa has none')
    // The inherited route is what the empty select shows.
    expect(rowOf(w, 'mr-review').get('select').attributes('data-placeholder')).toContain('OA · M1')
  })

  // A group row is only as good as the members it serves: the backend sends `partial` or
  // `refused: <codes>` with one line per member reason, and the row must not read "OK".
  it('shows a group row with refused members as partial or refused, with every reason', async () => {
    const group = rows[1]
    const w = await mountTab(
      [provider({})],
      [],
      [
        {
          ...group,
          state: 'partial',
          detail: 'kb-agentic needs tools; oa has none\nkb-code-search needs tools; oa has none',
        },
        {
          ...group,
          id: 'group:review-lanes',
          group: 'review-lanes',
          state: 'refused: paid-call-denied',
          detail: 'verification mode: oa is paid (inner-review)',
        },
      ],
    )
    const partial = rowOf(w, 'group:backend-text')
    expect(partial.get('.tag').attributes('data-type')).toBe('warning')
    expect(partial.get('.tag').text()).toBe('aiProviders.routes.partial')
    expect(partial.text()).not.toContain('aiProviders.routes.ok')
    expect(partial.get('.route-state__detail').text()).toContain(
      'kb-agentic needs tools; oa has none',
    )
    expect(partial.get('.route-state__detail').text()).toContain('kb-code-search needs tools')
    const refused = rowOf(w, 'group:review-lanes')
    expect(refused.get('.tag').attributes('data-type')).toBe('danger')
    expect(refused.get('.tag').text()).toBe('refused: paid-call-denied')
    expect(refused.text()).toContain('verification mode: oa is paid (inner-review)')
  })

  it('saves a purpose on change and the toast Undo calls undo (or clear for a first route)', async () => {
    const w = await mountTab()
    await choose(w, 'attempt-agent:opencode', 'oa|m1')
    expect(api.setRoute).toHaveBeenCalledWith('attempt-agent:opencode', 'oa', 'm1')
    await choose(w, 'mr-review', 'oa|m1')
    expect(api.setRoute).toHaveBeenCalledWith('mr-review', 'oa', 'm1')

    const undoOf = async (call: number) => {
      const opts = vi.mocked(ElMessage.success).mock.calls[call]![0] as { message: unknown }
      const holder = mount(
        { render: () => opts.message as never },
        { global: { stubs: stubs } },
      )
      await holder.get('button').trigger('click')
      await flushPromises()
    }
    await undoOf(0)
    expect(api.clearRoute).not.toHaveBeenCalled()
    expect(api.undoRoute).toHaveBeenCalledWith('attempt-agent:opencode')
    await undoOf(1)
    expect(api.clearRoute).toHaveBeenCalledWith('mr-review')
  })

  it('switches a group in two interactions on the tab (open select, pick) and lists kept members', async () => {
    api.setGroupRoute.mockResolvedValue({
      before: null,
      after: null,
      kept: [{ purposeId: 'kb-agentic', reason: 'needs tools' }],
    })
    const w = await mountTab([
      provider({}),
      provider({
        id: 'oc',
        displayName: 'OC',
        models: [{ modelId: 'x', displayName: 'X', enabled: true }],
      }),
    ])
    await choose(w, 'group:backend-text', 'oc|x')
    expect(api.setGroupRoute).toHaveBeenCalledWith('backend-text', 'oc', 'x')
    expect(api.setRoute).not.toHaveBeenCalled()
    const opts = vi.mocked(ElMessage.success).mock.calls[0]![0] as { message: unknown }
    const holder = mount({ render: () => opts.message as never }, { global: { stubs: stubs } })
    expect(holder.text()).toContain('kb-agentic: needs tools')
  })

  it('names price-missing in a confirm for an unpriced paid model, and cancel saves nothing', async () => {
    const list = [provider({ budgetUsd: 5 })]
    const w = await mountTab(list, [])
    expect(rowOf(w, 'mr-review').text()).toContain('aiProviders.routes.noPriceMark')
    vi.mocked(ElMessageBox.confirm).mockRejectedValueOnce('cancel')
    await choose(w, 'mr-review', 'oa|m1')
    expect(vi.mocked(ElMessageBox.confirm).mock.calls[0]![0]).toContain('price-missing')
    expect(api.setRoute).not.toHaveBeenCalled()

    vi.mocked(ElMessageBox.confirm).mockResolvedValueOnce({ action: 'confirm' } as never)
    await choose(w, 'mr-review', 'oa|m1')
    expect(api.setRoute).toHaveBeenCalledWith('mr-review', 'oa', 'm1')
  })

  it('asks nothing for a priced model', async () => {
    const w = await mountTab(
      [provider({ budgetUsd: 5 })],
      [{ modelId: 'm1', inPerM: 1, outPerM: 2 }],
    )
    await choose(w, 'mr-review', 'oa|m1')
    expect(ElMessageBox.confirm).not.toHaveBeenCalled()
    expect(api.setRoute).toHaveBeenCalled()
  })

  it('goes back to the previous route with a button (group by rewriting the group row)', async () => {
    const w = await mountTab()
    const back = rowOf(w, 'group:backend-text')
      .findAll('button')
      .find((b) => b.text().includes('aiProviders.routes.back'))
    expect(back?.text()).toContain('OA · m0')
    await back!.trigger('click')
    await flushPromises()
    expect(api.setGroupRoute).toHaveBeenCalledWith('backend-text', 'oa', 'm0')
    // A purpose row with no previous route has no Back button; it can be cleared instead.
    const opencode = rowOf(w, 'attempt-agent:opencode')
    expect(opencode.text()).not.toContain('aiProviders.routes.back')
    const clear = opencode.findAll('button').find((b) => b.text().includes('routes.clear'))
    await clear!.trigger('click')
    await flushPromises()
    expect(api.clearRoute).toHaveBeenCalledWith('attempt-agent:opencode')
    expect(rowOf(w, 'group:backend-text').text()).not.toContain('routes.clear')
  })

  it('shows the code of a refused write and never a success toast', async () => {
    api.setRoute.mockRejectedValueOnce(
      new ApiError({
        kind: 'http',
        status: 409,
        message: 'purpose cannot use that wire',
        code: 'wire-mismatch',
      }),
    )
    const w = await mountTab()
    await choose(w, 'mr-review', 'oa|m1')
    expect(ElMessage.error).toHaveBeenCalledTimes(1)
    expect(vi.mocked(ElMessage.error).mock.calls[0]![0]).toContain('wire-mismatch')
    expect(ElMessage.success).not.toHaveBeenCalled()
  })

  it('shows the load error with a retry instead of an empty table', async () => {
    api.list.mockResolvedValue([provider({})])
    api.routes.mockRejectedValueOnce(new Error('HTTP 500'))
    api.state.mockResolvedValue({ budgets: [] })
    const w = mount(RoutesTab, { global: { stubs: stubs, mocks: { $t: tr } } })
    await flushPromises()
    expect(w.text()).toContain('HTTP 500')
    expect(w.find('.row').exists()).toBe(false)
    api.routes.mockResolvedValue(rows)
    await w.get('[data-test=load-error-retry]').trigger('click')
    await flushPromises()
    expect(w.findAll('.row')).toHaveLength(rows.length)
  })
})
