import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useKbStore } from './kb'

// The store over the default (mock) provider — offline + deterministic, so the store behaviour is
// verifiable without a backend.
describe('kb store (over the mock provider)', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    const store = useKbStore()
    store.useProvider('mock')
  })

  it('loads the browse tree', async () => {
    const store = useKbStore()
    await store.loadTree()
    expect(store.tree.length).toBeGreaterThan(0)
  })

  it('opens a document', async () => {
    const store = useKbStore()
    await store.openDocument('static:standards/git-convention')
    expect(store.current?.id).toBe('static:standards/git-convention')
  })

  // KnowledgeView shows the results pane ahead of the document pane: a citation opened with hits
  // still held would load the document and show nothing new.
  it('opening a citation clears the search results so the document shows', async () => {
    const store = useKbStore()
    await store.runSearch('git')
    expect(store.results).not.toBeNull()
    await store.openCitation('static:standards/git-convention')
    expect(store.results).toBeNull()
    expect(store.current?.id).toBe('static:standards/git-convention')
  })

  it('multi-select language toggle: source always on, extra languages toggle columns', async () => {
    const store = useKbStore()
    await store.openDocument('static:standards/git-convention')
    const source = store.current!.sourceLang
    expect(store.columns).toContain(source)

    store.toggleLang(source) // the source column cannot be deselected
    expect(store.columns).toContain(source)

    const extra = source === 'zh' ? 'de' : 'zh'
    store.toggleLang(extra)
    expect(store.columns).toContain(extra)
    store.toggleLang(extra)
    expect(store.columns).not.toContain(extra)
  })

  it('does not fetch a translation for a body the document already provides', async () => {
    const store = useKbStore()
    await store.openDocument('static:standards/git-convention')
    // The mock corpus is trilingual — selecting zh must not enter a loading state.
    store.toggleLang('zh')
    expect(store.translations.zh).toBeUndefined()
  })

  it('searches and records a grounded assistant turn that cites retrieved chunks', async () => {
    const store = useKbStore()
    await store.runSearch('sepa mandate')
    expect(store.results?.chunks.length).toBeGreaterThan(0)

    await store.ask('how is the sepa mandate exported?')
    const turn = store.assistant.at(-1)
    expect(turn?.citations.length).toBeGreaterThan(0)
    // The citation resolves through the same provider — grounding holds end to end.
    const cite = turn!.citations[0]
    await store.openCitation(cite.documentId)
    expect(store.current?.id).toBe(cite.documentId)
  })

  it('clears results on an empty query', async () => {
    const store = useKbStore()
    await store.runSearch('sepa')
    await store.runSearch('  ')
    expect(store.results).toBeNull()
  })

  it('deepSearch flag defaults off and toggles via setDeepSearch', () => {
    const store = useKbStore()
    expect(store.deepSearch).toBe(false)
    store.setDeepSearch(true)
    expect(store.deepSearch).toBe(true)
  })

  it('codeSearch is off by default and toggled through setCodeSearch', () => {
    const store = useKbStore()
    expect(store.codeSearch).toBe(false)
    store.setCodeSearch(true)
    expect(store.codeSearch).toBe(true)
  })
})

// Route B (design 2026-07-15 §8): plugin-KB selection + CLI-mode toggle + per-conversation threadId.
describe('kb store — plugin-KB CLI mode (route B)', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  afterEach(() => vi.restoreAllMocks())

  it('setSelectedKb resets cliMode and threadId', () => {
    const store = useKbStore()
    store.cliMode = true
    store.threadId = 'old'
    store.setSelectedKb('pk')
    expect(store.selectedKb).toBe('pk')
    expect(store.cliMode).toBe(false)
    expect(store.threadId).toBeNull()
  })

  it('setCliMode(true) mints a threadId, setCliMode(false) clears it', () => {
    const store = useKbStore()
    store.setSelectedKb('pk')
    store.setCliMode(true)
    expect(store.cliMode).toBe(true)
    expect(typeof store.threadId).toBe('string')
    store.setCliMode(false)
    expect(store.cliMode).toBe(false)
    expect(store.threadId).toBeNull()
  })

  it('setCliMode does not throw in an insecure context where crypto.randomUUID is unavailable', () => {
    // Non-localhost + plain HTTP dev origin: crypto exists but randomUUID is undefined (secure-context
    // only). getRandomValues still works → a UUID-shaped string; must never throw.
    const original = globalThis.crypto.randomUUID
    // @ts-expect-error — simulate an insecure context by removing randomUUID.
    globalThis.crypto.randomUUID = undefined
    try {
      const store = useKbStore()
      store.setSelectedKb('pk')
      expect(() => store.setCliMode(true)).not.toThrow()
      expect(typeof store.threadId).toBe('string')
      expect((store.threadId ?? '').length).toBeGreaterThan(0)
    } finally {
      globalThis.crypto.randomUUID = original
    }
  })

  it('loadPluginKbs populates the list from the backend', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify([{ id: 'pk', label: 'Paradise Knowledge', modes: ['cli'] }]), {
        status: 200,
      }),
    )
    const store = useKbStore()
    await store.loadPluginKbs()
    expect(store.pluginKbs).toEqual([{ id: 'pk', label: 'Paradise Knowledge', modes: ['cli'] }])
  })
})
