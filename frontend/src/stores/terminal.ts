import { defineStore } from 'pinia'
import { demoToken } from '@/agent/runStatus'
import { useAuthStore } from '@/stores/auth'
import type {
  ConnectionProfile,
  ProfileDraft,
  StoreCredentialInput,
  TabTarget,
  TerminalService,
  TerminalSession,
} from '@/terminal/contract'
import { createTerminalService } from '@/terminal/provider'
import { defaultProviderMode, type ProviderMode } from '@/providerMode'
import { settle, surfaced } from '@/utils/asyncGuard'
import {
  addTab,
  closeTab as closeTabReducer,
  makeTab,
  patchTab,
  statusForError,
  type TerminalTab,
} from '@/terminal/targets'
import { fallbackT, type T } from '@/terminal/translate'

// The terminal store (DESIGN-0022 §Frontend). Owns the connection profiles + the open tabs (each with a
// connection target + status); profile CRUD + session open ride the provider seam (demo = mock,
// real = governed `/api/terminal`). The live `TerminalSession` objects are non-reactive (held off the
// reactive state, by tab id) — the view binds them to its xterm instances.
// Provider selection: a terminal-specific override `VITE_TERMINAL_PROVIDER=real|mock` (the real arm
// connects the governed `/api/terminal` BFF + the ssh2 PTY WebSocket gateway); when unset it follows
// the app-wide `defaultProviderMode` (real by default). The override exists because real SSH is the
// riskiest backend, so an operator can pin the terminal to mock without affecting the rest of the app.
function resolveTerminalMode(raw: string | undefined): ProviderMode {
  if (raw === 'real' || raw === 'mock') return raw
  return defaultProviderMode
}
const terminalMode = resolveTerminalMode(import.meta.env.VITE_TERMINAL_PROVIDER)

let service: TerminalService | null = null
function svc(t: T = fallbackT): TerminalService {
  service ??= createTerminalService(
    terminalMode,
    () => demoToken(useAuthStore().currentUser?.username),
    t,
  )
  return service
}

// Live sessions, keyed by tab id. Intentionally outside Pinia state (not serializable / not reactive).
const sessions = new Map<string, TerminalSession>()

interface TerminalState {
  profiles: ConnectionProfile[]
  tabs: TerminalTab[]
  activeTabId: string
  loading: boolean
  busy: boolean
  seq: number
  // Profile CRUD had `try`/`finally` and no `catch`, so a failed read or write rejected into
  // whatever called it -- and `TerminalView` calls `loadProfiles()` from `onMounted` with nothing
  // to catch it. Rendered by TerminalView above the tab strip.
  error: string | null
}

export const useTerminalStore = defineStore('terminal', {
  state: (): TerminalState => ({
    profiles: [],
    tabs: [],
    activeTabId: '',
    loading: false,
    busy: false,
    seq: 0,
    error: null,
  }),

  getters: {
    activeTab: (state): TerminalTab | undefined =>
      state.tabs.find((t) => t.id === state.activeTabId),
  },

  actions: {
    session(tabId: string): TerminalSession | undefined {
      return sessions.get(tabId)
    },

    async loadProfiles(t: T = fallbackT) {
      this.loading = true
      this.error = null
      try {
        this.profiles = await surfaced(
          () => svc(t).listProfiles(),
          t('terminal.errors.loadProfiles'),
          (message) => (this.error = message),
        )
      } finally {
        this.loading = false
      }
    },

    createProfile(draft: ProfileDraft, t: T = fallbackT) {
      return this.writeProfile(
        () => svc(t).createProfile(draft),
        'terminal.errors.createProfile',
        t,
      )
    },

    updateProfile(id: string, draft: ProfileDraft, t: T = fallbackT) {
      return this.writeProfile(
        () => svc(t).updateProfile(id, draft),
        'terminal.errors.updateProfile',
        t,
      )
    },

    deleteProfile(id: string, t: T = fallbackT) {
      return this.writeProfile(() => svc(t).deleteProfile(id), 'terminal.errors.deleteProfile', t)
    },

    // One profile write: `busy` while it runs, the failure recorded and rethrown, the list re-read
    // after a success.
    async writeProfile(write: () => Promise<unknown>, failureKey: string, t: T = fallbackT) {
      this.busy = true
      try {
        await surfaced(write, t(failureKey), (message) => (this.error = message))
        await this.loadProfiles(t)
      } finally {
        this.busy = false
      }
    },

    storeCredential(input: StoreCredentialInput) {
      return svc().storeCredential(input)
    },

    // Open a new tab against a target and connect it. The returned session (if any) is the live handle
    // the view binds to its xterm; status transitions reflect connecting → connected | refusal states.
    async openTab(
      target: TabTarget,
      t: T = fallbackT,
    ): Promise<{ tabId: string; session?: TerminalSession }> {
      const id = `tab-${++this.seq}`
      const label =
        target === 'mock' ? undefined : this.profiles.find((p) => p.id === target)?.label
      this.tabs = addTab(this.tabs, makeTab(id, target, label, t))
      this.activeTabId = id
      this.tabs = patchTab(this.tabs, id, { status: 'connecting' })
      const outcome = await settle(
        () => svc(t).openSession(target),
        t('terminal.errors.openSession'),
      )
      if (outcome.status === 'failed') {
        const { status, message } = statusForError(outcome.error, t)
        this.tabs = patchTab(this.tabs, id, { status, message })
        return { tabId: id }
      }
      const session = outcome.value
      // The tab the session was opened for may have been closed while it was still connecting. The
      // context this result belongs to is that tab, and `closeTab` could not close a session that
      // did not exist yet -- so this is where the WebSocket and its server-side PTY slot are
      // released. Storing it instead resurrects a tab the user dismissed and leaks the slot.
      if (!this.tabs.some((t) => t.id === id)) {
        session.close()
        return { tabId: id }
      }
      sessions.set(id, session)
      this.tabs = patchTab(this.tabs, id, { status: 'connected', sessionId: session.sessionId })
      return { tabId: id, session }
    },

    // Mark a tab disconnected when its session ends (exit / idle close).
    // The session has ended, so its handle goes too: the pane renders only connected tabs, and a
    // handle kept here would outlive the tab for the life of the page.
    markDisconnected(tabId: string) {
      sessions.delete(tabId)
      this.tabs = patchTab(this.tabs, tabId, { status: 'closed' })
    },

    setActive(id: string) {
      this.activeTabId = id
    },

    closeTab(id: string) {
      sessions.get(id)?.close()
      sessions.delete(id)
      const { tabs, nextActive } = closeTabReducer(this.tabs, id, this.activeTabId)
      this.tabs = tabs
      this.activeTabId = nextActive
    },
  },
})
