import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'
import { useTerminalStore } from './terminal'

// Over the in-session mock provider (VITE_PROVIDER_MODE=mock in .env.test): the 'mock' target opens
// a simulated session without a backend.
describe('terminal store: tabs', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  // The pane reports a session that ended; its handle must not stay behind for the page's life.
  it('drops the session handle when the session ends', async () => {
    const store = useTerminalStore()
    const { tabId, session } = await store.openTab('mock')
    expect(session).toBeDefined()
    expect(store.session(tabId)).toBe(session)
    store.markDisconnected(tabId)
    expect(store.session(tabId)).toBeUndefined()
    expect(store.tabs.find((t) => t.id === tabId)?.status).toBe('closed')
  })

  it('closing a background tab keeps the tab the user is looking at', async () => {
    const store = useTerminalStore()
    const { tabId: first } = await store.openTab('mock')
    const { tabId: second } = await store.openTab('mock')
    store.setActive(first)
    store.closeTab(second)
    expect(store.activeTabId).toBe(first)
  })

  it('closing a tab twice leaves the active tab alone', async () => {
    const store = useTerminalStore()
    const { tabId: first } = await store.openTab('mock')
    const { tabId: second } = await store.openTab('mock')
    store.closeTab(first)
    expect(store.activeTabId).toBe(second)
    store.closeTab(first)
    expect(store.activeTabId).toBe(second)
  })
})
