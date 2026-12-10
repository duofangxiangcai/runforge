import { describe, expect, it, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { useKbStore } from '@/stores/kb'
import { useAuthStore } from '@/stores/auth'

// Prevent the real ui-kit from loading (it imports element-plus CSS which jsdom can't parse).
vi.mock('@/i18n/composable', () => ({ useI18n: () => ({ t: (k: string) => k, locale: 'en' }) }))

// The store's sessionToken() calls demoToken(); stub it so onMounted's loadPluginKbs() is inert.
vi.mock('@/agent/runStatus', () => ({ demoToken: () => null }))

// ElTooltip must render its default slot so the CLI control inside it is queryable; the rest are
// inert stubs (we assert on the plain wrapper elements this component adds, not on Ui internals).
const stubs = {
  ElOption: {
    props: ['label', 'value', 'disabled'],
    template: '<option :value="value" :disabled="disabled">{{ label ?? value }}</option>',
  },
  AppIcon: true,
  ElButton: true,
  ElScrollbar: { template: '<div><slot /></div>' },
  ElTag: true,
  ElInput: true,
  // `content` is mirrored onto an attribute so a test can read WHICH tooltip text the panel chose —
  // the disabled code-search switch's whole job is to explain itself, and a stub that swallows the
  // content would let it explain nothing and still pass.
  ElTooltip: { props: ['content'], template: '<div :data-tip="content"><slot /></div>' },
  ElSwitch: true,
  ElSelect: true,
  // The caveat has its own spec; this marker only proves the panel wires a turn's `degraded` to it —
  // a store that carries the caveat while nothing renders it is the bug being fixed here.
  KbDegradedNotice: { props: ['reason'], template: '<div class="degraded">{{ reason }}</div>' },
  ElAlert: {
    props: { title: String, description: String, type: String },
    template:
      '<div class="alert" :data-type="type">' +
      '<b class="alert__title">{{ title }}</b><p class="alert__desc">{{ description }}</p></div>',
  },
}

async function mountPanel() {
  const wrapper = mount((await import('./KbAssistantPanel.vue')).default, {
    global: { stubs },
  })
  await flushPromises()
  return wrapper
}

describe('KbAssistantPanel — plugin-KB CLI mode (route B)', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('hides the plugin-KB row when no plugin-KBs are registered', async () => {
    const wrapper = await mountPanel()
    expect(wrapper.find('.kb-assistant__kbrow').exists()).toBe(false)
  })

  it('shows the dropdown but not the CLI toggle until a plugin-KB is selected', async () => {
    const wrapper = await mountPanel()
    const kb = useKbStore()
    kb.pluginKbs = [{ id: 'pk', label: 'Paradise Knowledge', modes: ['cli'] }]
    await nextTick()
    expect(wrapper.find('.kb-assistant__kbrow').exists()).toBe(true)
    expect(wrapper.find('.kb-assistant__cli').exists()).toBe(false)

    kb.setSelectedKb('pk')
    await nextTick()
    expect(wrapper.find('.kb-assistant__cli').exists()).toBe(true)
  })
})

// design 2026-08-04 §6.1 — the caveat has to be on screen, not merely in the store.
describe('KbAssistantPanel — the degraded caveat', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('renders the caveat above the answer it qualifies', async () => {
    const wrapper = await mountPanel()
    useKbStore().assistant = [
      { question: 'q', answer: 'the answer', citations: [], degraded: { reason: 'index-empty' } },
    ]
    await nextTick()

    expect(wrapper.find('.degraded').text()).toBe('index-empty')
    // The answer is still rendered — a degraded retrieval is not a failure.
    expect(wrapper.find('.kb-turn__a').text()).toBe('the answer')
    // A caveat below the answer is a caveat a skimming reader has already walked past. Compare DOM
    // node order, not string offsets — the template's own comment mentions the answer.
    const nodes = [...wrapper.find('.kb-turn').element.children]
    const at = (cls: string) => nodes.findIndex((n) => n.classList.contains(cls))
    expect(at('degraded')).toBeGreaterThanOrEqual(0)
    expect(at('degraded')).toBeLessThan(at('kb-turn__a'))
  })

  // c0ddbee — a refusal the backend made before the stream opened. The sentence it wrote is the only
  // thing that says which knowledge bases WOULD have worked, so it has to reach the screen.
  it('renders the refusal headline plus the backend’s own sentence', async () => {
    const wrapper = await mountPanel()
    const detail = 'kb.ask: unknown plugin KB "nope" (CLI mode is available for: pk)'
    useKbStore().assistant = [
      { question: 'q', answer: '', citations: [], refusal: { kind: 'input', detail } },
    ]
    await nextTick()

    expect(wrapper.find('.alert__title').text()).toBe('knowledge.askRefusedInput')
    expect(wrapper.find('.alert__desc').text()).toBe(detail)
    // An error, not a caveat: there is no answer here at all.
    expect(wrapper.find('.alert').attributes('data-type')).toBe('error')
  })

  it('gives the 503 its own headline — the two refusals are for two different people', async () => {
    const wrapper = await mountPanel()
    useKbStore().assistant = [
      { question: 'q', answer: '', citations: [], refusal: { kind: 'unavailable', detail: 'd' } },
    ]
    await nextTick()

    expect(wrapper.find('.alert__title').text()).toBe('knowledge.askRefusedUnavailable')
  })

  // The fallback path used to stuff a hard-coded English sentence into `answer`, so "the request failed" looked
  // just like "the assistant answered" on screen, and only English readers could read it. It is now an error notice with wording from i18n.
  it('renders the localized failure headline plus the underlying error text', async () => {
    const wrapper = await mountPanel()
    useKbStore().assistant = [
      { question: 'q', answer: '', citations: [], failure: { detail: 'Failed to fetch' } },
    ]
    await nextTick()

    expect(wrapper.find('.alert__title').text()).toBe('knowledge.askFailed')
    expect(wrapper.find('.alert__desc').text()).toBe('Failed to fetch')
    expect(wrapper.find('.alert').attributes('data-type')).toBe('error')
  })

  // Half an answer stays on screen (those characters really did arrive), but the "unfinished" notice has to sit beside it.
  it('keeps a half-streamed answer visible next to the failure alert', async () => {
    const wrapper = await mountPanel()
    useKbStore().assistant = [
      { question: 'q', answer: 'SEPA exports run', citations: [], failure: { detail: 'boom' } },
    ]
    await nextTick()

    expect(wrapper.find('.kb-turn__a').text()).toBe('SEPA exports run')
    expect(wrapper.find('.alert__title').text()).toBe('knowledge.askFailed')
  })

  it('renders nothing of the kind for a turn that answered', async () => {
    const wrapper = await mountPanel()
    useKbStore().assistant = [{ question: 'q', answer: 'a', citations: [] }]
    await nextTick()

    expect(wrapper.find('.alert').exists()).toBe(false)
  })

  it('renders no caveat for a trustworthy turn', async () => {
    const wrapper = await mountPanel()
    useKbStore().assistant = [{ question: 'q', answer: 'a', citations: [] }]
    await nextTick()

    expect(wrapper.find('.degraded').exists()).toBe(false)
  })
})

// The switch is defence in depth, not the gate — KbController.ask still 403s a non-admin who sends
// codeSearch: true. This only decides whether a non-admin ever sees the control to try.
describe('KbAssistantPanel — admin-only code-search switch', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('a non-admin does not see the code-search switch', async () => {
    useAuthStore().currentUser = { username: 'u', name: 'Dev', side: 'DE', role: 'Developer' }
    const wrapper = await mountPanel()

    expect(wrapper.find('[data-test="code-search-switch"]').exists()).toBe(false)
  })

  it('an admin sees it, and it is off by default', async () => {
    useAuthStore().currentUser = { username: 'u', name: 'Admin', side: 'DE', role: 'Admin' }
    const wrapper = await mountPanel()

    expect(wrapper.find('[data-test="code-search-switch"]').exists()).toBe(true)
    expect(useKbStore().codeSearch).toBe(false)
  })

  // `knowledge.codeSearch` is written in all three languages and the i18n test asserts it exists, yet the component
  // never rendered it -- two bare switches side by side in the footer, indistinguishable without hovering. By
  // contrast the CLI switch (`kb-assistant__cli-label`) does have a visible label.
  it('the switch has a visible label, not just a tooltip', async () => {
    useAuthStore().currentUser = { username: 'u', name: 'Admin', side: 'DE', role: 'Admin' }
    const wrapper = await mountPanel()

    expect(wrapper.find('.kb-assistant__code-label').text()).toBe('knowledge.codeSearch')
  })
})

// I2 -- with cliMode (route B) and code search both on, the backend does not even read `codeSearch`: the request
// goes through plugin-KB's own retrieval proxy and code search is silently discarded. The human ruling makes them mutually exclusive in the frontend only, and by **disabling** rather than hiding.
describe('KbAssistantPanel -- code search and CLI mode are mutually exclusive', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  const asAdmin = () => {
    useAuthStore().currentUser = { username: 'u', name: 'Admin', side: 'DE', role: 'Admin' }
  }

  it('with CLI mode off the switch is usable and the tooltip is the cost notice', async () => {
    asAdmin()
    const wrapper = await mountPanel()

    const sw = wrapper.find('[data-test="code-search-switch"]')
    // The UiSwitch here is VTU's automatic stub, and `:disabled` lands verbatim as a string attribute, so both
    // directions assert a concrete value -- asserting only `toBeDefined()` would be satisfied by an attribute that is forever "false".
    expect(sw.attributes('disabled')).toBe('false')
    expect(wrapper.find('.kb-assistant__code').element.parentElement?.dataset.tip).toBe(
      'knowledge.codeSearchHint',
    )
  })

  it('with CLI mode on the switch is disabled -- and still on the page, not gone', async () => {
    asAdmin()
    const wrapper = await mountPanel()
    const kb = useKbStore()
    kb.pluginKbs = [{ id: 'pk', label: 'Paradise Knowledge', modes: ['cli'] }]
    kb.setSelectedKb('pk')
    kb.setCliMode(true)
    await nextTick()

    const sw = wrapper.find('[data-test="code-search-switch"]')
    // Disabled, not hidden: a control that vanished is more confusing than a control that is disabled.
    expect(sw.exists()).toBe(true)
    expect(sw.attributes('disabled')).toBe('true')
    // And it has to say why -- an unexplained greyed-out switch is the same puzzle as one that vanished.
    expect(wrapper.find('.kb-assistant__code').element.parentElement?.dataset.tip).toBe(
      'knowledge.codeSearchCliModeHint',
    )
  })
})

// A status the ternary doesn't recognize used to fall into `statusReading`'s "reading a source" text —
// a confidently wrong label, worse than the blank the code_search_started event was added to replace.
describe('KbAssistantPanel — the code-search status line', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('shows its own status wording on the code channel rather than falling into the reading branch', async () => {
    const wrapper = await mountPanel()
    useKbStore().assistant = [
      { question: 'q', answer: '', citations: [], status: { type: 'code_searching' } },
    ]
    await nextTick()

    // This spec's useI18n mock returns the raw key (see the `t: (k) => k` mock above, and every other
    // assertion in this file, e.g. `.toBe('knowledge.askRefusedInput')`) — so the on-screen text here
    // is the key, not the zh/en copy Step 3 writes into the real locale file.
    expect(wrapper.text()).toContain('knowledge.codeSearching')
    expect(wrapper.text()).not.toContain('knowledge.statusReading')
  })
})

describe('KbAssistantPanel -- keyboard and labels', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('Esc closes the panel', async () => {
    const wrapper = await mountPanel()
    await wrapper.find('.kb-assistant').trigger('keydown', { key: 'Escape' })
    expect(wrapper.emitted('close')).toHaveLength(1)
  })

  it('Enter during IME composition does not send, a plain Enter does', async () => {
    const ask = vi.spyOn(useKbStore(), 'ask').mockResolvedValue(undefined as never)
    const wrapper = await mountPanel()
    const input = wrapper.findComponent({ name: 'ElInput' })
    input.vm.$emit('update:modelValue', 'αβγ')
    await nextTick()
    await input.trigger('keydown', { key: 'Enter', isComposing: true })
    expect(ask).not.toHaveBeenCalled()
    await input.trigger('keydown', { key: 'Enter' })
    expect(ask).toHaveBeenCalledWith('αβγ')
  })

  it('names the icon-only buttons and the deep-search switch', async () => {
    const wrapper = await mountPanel()
    const labels = wrapper
      .findAllComponents({ name: 'ElButton' })
      .map((b) => b.attributes('aria-label'))
    expect(labels).toEqual(['knowledge.assistantClose', 'knowledge.assistantSend'])
    expect(wrapper.findAllComponents({ name: 'ElSwitch' })[0].attributes('right-label')).toBe(
      'knowledge.deepSearch',
    )
  })
})

describe('KbAssistantPanel — scope controls, geometry', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('locks the knowledge-base choice and the CLI switch while a turn is running', async () => {
    const wrapper = await mountPanel()
    const kb = useKbStore()
    kb.pluginKbs = [{ id: 'pk', label: 'Paradise Knowledge', modes: ['cli'] }]
    kb.setSelectedKb('pk')
    kb.asking = true
    await nextTick()
    const select = wrapper.find('.kb-assistant__kb-select')
    const cli = wrapper.find('.kb-assistant__cli el-switch-stub')
    expect(select.attributes('disabled')).toBe('true')
    expect(cli.attributes('disabled')).toBe('true')
    kb.asking = false
    await nextTick()
    expect(select.attributes('disabled')).toBe('false')
    expect(cli.attributes('disabled')).toBe('false')
  })

  it('switches deep search through the store action', async () => {
    const wrapper = await mountPanel()
    const set = vi.spyOn(useKbStore(), 'setDeepSearch')
    wrapper.findAllComponents({ name: 'ElSwitch' })[0].vm.$emit('update:modelValue', true)
    expect(set).toHaveBeenCalledWith(true)
  })

  it('pulls the panel back into a window that shrank', async () => {
    const wrapper = await mountPanel()
    const el = wrapper.element as HTMLElement
    const width = window.innerWidth
    const height = window.innerHeight
    try {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 300 })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 300 })
      window.dispatchEvent(new Event('resize'))
      await nextTick()
      expect(el.style.left).toBe('0px')
      expect(el.style.top).toBe('0px')
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: height })
      wrapper.unmount()
    }
  })
})
