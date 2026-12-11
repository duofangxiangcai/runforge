import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'

// Prevent the real ui-kit from loading (it imports element-plus CSS which jsdom can't parse).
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
  useI18n: () => ({ t: (k: string) => k, locale: 'en' }),
  ElMessage: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn() },
}))
// Offline provider: the view's onMounted loads the browse tree, which is not what this spec is about.
vi.mock('@/providerMode', () => ({
  defaultProviderMode: 'mock',
  resolveProviderMode: (r: string) => r,
}))

import { flushPromises, mount } from '@vue/test-utils'
import KnowledgeView from './KnowledgeView.vue'
import { useKbStore } from '@/stores/kb'

// Marker stub — the caveat has its own spec; here we only prove the *search pane* wires the result's
// `degraded` to it. This is the third human-facing surface: the store carrying the caveat while the
// main pane renders "No matching sections" is the literal *unavailable-read-as-absent* render that
// design 2026-08-04 §6.1 calls its most severe failure mode.
const stubs = {
  ElOption: {
    props: ['label', 'value', 'disabled'],
    template: '<option :value="value" :disabled="disabled">{{ label ?? value }}</option>',
  },
  KbDegradedNotice: { props: ['reason'], template: '<div class="degraded">{{ reason }}</div>' },
  KbDocRenderer: true,
  KbAssistantPanel: true,
  AppPage: { template: '<div><slot name="header" /><slot /></div>' },
  ElEmpty: { props: ['description'], template: '<div class="empty">{{ description }}</div>' },
  // Renders its props as text so the assertions can see the message the user would read — the real
  // component takes title/description as PROPS, so an unstubbed one shows nothing in jsdom.
  ElAlert: {
    props: ['title', 'description', 'type'],
    template: '<div class="alert">{{ title }} {{ description }}</div>',
  },
  // Same reason as ElAlert: the real one renders its detail through a slot the stub lacks.
  LoadErrorAlert: {
    props: ['title', 'detail'],
    emits: ['retry'],
    template:
      '<div class="alert"><span>{{ title }} {{ detail }}</span><button class="retry" @click="$emit(\'retry\')" /></div>',
  },
  ElTree: true,
  ElSelect: true,
  ElInput: true,
  ElButton: true,
  AppIcon: true,
  ElTag: true,
}

const HIT = {
  ref: { documentId: 'doc-1', anchor: 'Export' },
  source: 'confluence' as const,
  title: 'Export',
  snippet: 'nightly',
  score: 0.7,
}

async function mountView() {
  const wrapper = mount(KnowledgeView, { global: { stubs, mocks: { $t: (k: string) => k } } })
  await flushPromises()
  return wrapper
}

describe('KnowledgeView search pane — the degraded caveat', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('renders the caveat instead of an unqualified "No matching sections"', async () => {
    const wrapper = await mountView()
    useKbStore().results = { chunks: [], asOf: '2026-08-04', degraded: { reason: 'index-empty' } }
    await nextTick()

    expect(wrapper.find('.degraded').text()).toBe('index-empty')
    // "No matching sections" is a claim about the knowledge base that this search never established.
    expect(wrapper.find('.empty').text()).toBe('knowledge.noMatchingSectionsDegraded')
    expect(wrapper.find('.empty').text()).not.toBe('knowledge.noMatchingSections')
  })

  it('renders it above the result count — the count is itself the misleading claim', async () => {
    const wrapper = await mountView()
    useKbStore().results = { chunks: [], degraded: { reason: 'grants-unavailable' } }
    await nextTick()

    // DOM node order, not string offsets: a caveat below the "0 result(s)" line is a caveat the
    // reader reaches after they have already concluded the knowledge base has nothing.
    const nodes = [...wrapper.find('.degraded').element.parentElement!.children]
    const at = (cls: string) => nodes.findIndex((n) => n.classList.contains(cls))
    expect(at('degraded')).toBeGreaterThanOrEqual(0)
    expect(at('kb-results__head')).toBeGreaterThanOrEqual(0)
    expect(at('degraded')).toBeLessThan(at('kb-results__head'))
  })

  it('renders it over a NON-empty result list too — a partial list is untrustworthy as well', async () => {
    const wrapper = await mountView()
    useKbStore().results = { chunks: [HIT], degraded: { reason: 'embedder-unavailable' } }
    await nextTick()

    expect(wrapper.find('.degraded').text()).toBe('embedder-unavailable')
    // The hits are still shown — a degraded retrieval is not a failure.
    expect(wrapper.findAll('.kb-result')).toHaveLength(1)
  })

  it('renders no caveat for a trustworthy search, empty or not', async () => {
    const wrapper = await mountView()
    const kb = useKbStore()
    kb.results = { chunks: [] }
    await nextTick()
    expect(wrapper.find('.degraded').exists()).toBe(false)
    expect(wrapper.find('.empty').text()).toBe('knowledge.noMatchingSections')

    kb.results = { chunks: [HIT] }
    await nextTick()
    expect(wrapper.find('.degraded').exists()).toBe(false)
  })
})

// §4.5 of the branch handoff: `kb.error` was set by SIX store actions and rendered by NOTHING. The
// worst render is the search one, and it is not "no feedback" — it is a confident wrong answer. The
// store assigns `this.query = text` BEFORE awaiting, and on failure leaves `this.results` untouched,
// so the pane keeps showing the previous query's hits under a header counting them and naming the NEW
// query: "5 result(s) for 'Mandate'" above five SEPA rows, with nothing on screen saying the search
// failed. Same family as the degraded caveat above — an unavailable read presented as an answer.
describe('KnowledgeView — a failed request says so', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('renders the store error where the reader is looking', async () => {
    const wrapper = await mountView()
    useKbStore().error = 'kb.search failed: 503 Service Unavailable'
    await nextTick()
    const alert = wrapper.find('.kb-error')
    expect(alert.exists()).toBe(true)
    expect(alert.text()).toContain('503 Service Unavailable')
  })

  it('shows the error ALONGSIDE results, not instead of them', async () => {
    // The error must not be an arm of the searching/results/document v-if chain: a stale result list
    // is exactly the state that needs the caveat most, and hiding the list would also hide the fact
    // that what is on screen is stale.
    const wrapper = await mountView()
    const kb = useKbStore()
    kb.results = { chunks: [HIT], asOf: '2026-08-04' }
    kb.error = 'boom'
    await nextTick()
    expect(wrapper.find('.kb-error').exists()).toBe(true)
    expect(wrapper.text()).toContain('Export')
  })

  it('renders nothing when there is no error', async () => {
    const wrapper = await mountView()
    expect(wrapper.find('.kb-error').exists()).toBe(false)
  })
})

// The refresh-status poll gives up after repeated failed reads and keeps the last status. That
// status is typically "running", so without a note the line would keep claiming a live refresh, and
// the button (disabled while a refresh runs) would block the click that starts the poll again.
describe('KnowledgeView status line: the refresh poll gave up', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  const running = {
    state: 'running' as const,
    startedAt: '2026-09-25T10:00:00.000Z',
    finishedAt: null,
    lastReport: null,
    lastError: null,
    asOf: '2026-09-25T09:00:00.000Z',
  }
  const refreshButton = (w: Awaited<ReturnType<typeof mountView>>) =>
    // The first header action (the refresh button); ElButton is stubbed, so select its stub tag.
    w.find('.kb-head el-button-stub')

  it('says the status stopped updating and lets the user refresh again', async () => {
    const wrapper = await mountView()
    const kb = useKbStore()
    kb.refresh = running
    kb.refreshPollStopped = true
    await nextTick()

    expect(wrapper.find('.kb-status').text()).toContain('knowledge.refreshPollStopped')
    expect(refreshButton(wrapper).attributes('disabled')).toBe('false')
  })

  it('shows no such note while the poll is live', async () => {
    const wrapper = await mountView()
    useKbStore().refresh = running
    await nextTick()

    expect(wrapper.find('.kb-status').text()).not.toContain('knowledge.refreshPollStopped')
    expect(refreshButton(wrapper).attributes('disabled')).toBe('true')
  })
})

describe('KnowledgeView — keyboard access, failure states and the empty tree', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('renders search results as buttons so the keyboard can open them', async () => {
    const wrapper = await mountView()
    useKbStore().results = { chunks: [HIT] }
    await nextTick()
    expect(wrapper.find('button.kb-result').exists()).toBe(true)
  })

  it('moves the divider with the arrow keys and exposes its value', async () => {
    // jsdom has no layout; give the body a width so the clamp has room to move.
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1200)
    const wrapper = await mountView()
    const bar = wrapper.find('.kb-resizer')
    expect(bar.attributes('tabindex')).toBe('0')
    expect(bar.attributes('aria-valuenow')).toBe('280')
    await bar.trigger('keydown', { key: 'ArrowRight' })
    expect(bar.attributes('aria-valuenow')).toBe('296')
    await bar.trigger('keydown', { key: 'Home' })
    expect(bar.attributes('aria-valuenow')).toBe('200')
    expect(bar.attributes('aria-valuemin')).toBe('200')
    expect(bar.attributes('aria-valuemax')).toBe('600')
  })

  it('clamps the tree width against the content minimum and drives the pane from it', async () => {
    // 800px body: End stops where the content pane would drop under its 360px minimum.
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800)
    const wrapper = await mountView()
    expect(wrapper.find('.kb-tree').exists()).toBe(true)
    expect(wrapper.find('.kb-main').exists()).toBe(true)

    const bar = wrapper.find('.kb-resizer')
    expect(bar.attributes('aria-valuemin')).toBe('200')
    expect(bar.attributes('aria-valuemax')).toBe('600')
    await bar.trigger('keydown', { key: 'End' })
    expect(bar.attributes('aria-valuenow')).toBe('440')
    expect(wrapper.find('.kb-body').attributes('style')).toContain('--kb-tree-w: 440px')
  })

  it('makes the first tree node a tab stop once the tree data has loaded', async () => {
    const treeStub = {
      template:
        '<div role="tree"><div v-for="d in data" :key="d.key" role="treeitem" tabindex="-1" /></div>',
      props: ['data'],
    }
    const wrapper = mount(KnowledgeView, {
      global: { stubs: { ...stubs, ElTree: treeStub }, mocks: { $t: (k: string) => k } },
    })
    await flushPromises()
    const title = { en: 'A', de: 'A', zh: 'A' }
    useKbStore().tree = [
      { key: 'a', type: 'document', source: 'confluence', title, documentId: 'a' },
      { key: 'b', type: 'document', source: 'confluence', title, documentId: 'b' },
    ]
    await flushPromises()
    const items = wrapper.findAll('[role="treeitem"]')
    expect(items.map((i) => i.attributes('tabindex'))).toEqual(['0', '-1'])
  })

  it('shows the empty-tree state only when the tree loaded and is empty', async () => {
    const wrapper = await mountView()
    const kb = useKbStore()
    kb.tree = []
    await nextTick()
    expect(wrapper.find('.kb-tree .empty').text()).toBe('knowledge.emptyTree')
  })

  it('does not call a failed load empty, and retries it', async () => {
    const wrapper = await mountView()
    const kb = useKbStore()
    kb.tree = []
    kb.error = 'tree read failed: 503'
    await nextTick()
    expect(wrapper.find('.kb-tree .empty').exists()).toBe(false)
    expect(wrapper.find('.kb-main .empty').exists()).toBe(false)
    expect(wrapper.find('.kb-error').text()).toContain('tree read failed: 503')
    const load = vi.spyOn(kb, 'loadTree').mockResolvedValue()
    await wrapper.find('.kb-error .retry').trigger('click')
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('marks a translation failure apart from the loading line', async () => {
    const wrapper = await mountView()
    const kb = useKbStore()
    kb.current = {
      id: 'd1',
      source: 'confluence',
      contentType: 'markdown',
      sourceLang: 'en',
      title: { de: '', en: 'Doc', zh: '' },
      body: { en: 'text' },
      translations: { en: 'authoritative' },
    } as never
    kb.selectedLangs = ['de']
    kb.translations = { de: { loading: false, error: 'upstream 500' } }
    await nextTick()
    const failed = wrapper.find('.kb-translating--failed')
    expect(failed.attributes('role')).toBe('alert')
    expect(failed.text()).toContain('upstream 500')
  })
})
