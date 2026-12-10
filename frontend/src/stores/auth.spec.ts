import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { AUTH_SESSION_KEY, authNavigation, useAuthStore } from '@/stores/auth'

// The store now logs in through the real provider (`POST /api/auth/login`); stub fetch to emulate the
// backend's three demo accounts (plaintext `demo`), returning the public profile or a 401.
const ACCOUNTS: Record<string, { name: string; role: string; side: string }> = {
  alice: { name: 'A. Example', role: 'CN Developer', side: 'CN' },
  bob: { name: 'B. Example', role: 'DE Developer', side: 'DE' },
  admin: { name: 'A. Admin', role: 'Admin', side: 'DE' },
}

let issued = 0

beforeEach(() => {
  sessionStorage.clear()
  localStorage.clear()
  setActivePinia(createPinia())
  issued = 0
  vi.spyOn(authNavigation, 'reloadTo').mockImplementation(() => undefined)
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      if (url === '/api/auth/logout') {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true }) } as Response)
      }
      const { username, password } = JSON.parse(String(init?.body)) as {
        username: string
        password: string
      }
      const acct = ACCOUNTS[username]
      if (!acct || password !== 'demo') {
        return Promise.resolve({
          ok: false,
          status: 401,
          json: () => Promise.resolve({}),
        } as Response)
      }
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({ ok: true, user: { username, ...acct }, token: `session-${++issued}` }),
      } as Response)
    }),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('auth store', () => {
  it('logs in a valid user and exposes identity + the Admin gate', async () => {
    const auth = useAuthStore()
    const result = await auth.login('admin', 'demo')
    expect(result.ok).toBe(true)
    expect(auth.isAuthenticated).toBe(true)
    expect(auth.isAiOpsRole).toBe(true)
  })

  it('keeps a non-Admin role out of the role gate', async () => {
    const auth = useAuthStore()
    await auth.login('alice', 'demo')
    expect(auth.isAiOpsRole).toBe(false)
  })

  it('rejects invalid credentials and stays logged out', async () => {
    const auth = useAuthStore()
    const result = await auth.login('alice', 'wrong')
    expect(result.ok).toBe(false)
    expect(auth.isAuthenticated).toBe(false)
  })

  it('keeps the session token the backend issued, and nothing derived from the user name', async () => {
    const auth = useAuthStore()
    await auth.login('alice', 'demo')
    expect(auth.token).toBe('session-1')
  })

  it('logout clears the current user and the token', async () => {
    const auth = useAuthStore()
    await auth.login('alice', 'demo')
    await auth.logout()
    expect(auth.isAuthenticated).toBe(false)
    expect(auth.token).toBeNull()
  })

  it('logout revokes the session on the backend with its own bearer', async () => {
    const auth = useAuthStore()
    await auth.login('alice', 'demo')
    await auth.logout()
    expect(fetch).toHaveBeenCalledWith(
      '/api/auth/logout',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer session-1' }),
      }),
    )
  })

  // A full reload is what drops every other store, the terminal WebSockets and the notification
  // stream: nothing held in memory survives it.
  it('logout reloads the whole page onto /login', async () => {
    const auth = useAuthStore()
    await auth.login('alice', 'demo')
    await auth.logout()
    expect(authNavigation.reloadTo).toHaveBeenCalledWith('/login')
  })

  it('logout still signs out locally and reloads when the backend cannot be reached', async () => {
    const auth = useAuthStore()
    await auth.login('alice', 'demo')
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new Error('offline'))),
    )
    await auth.logout()
    expect(auth.token).toBeNull()
    expect(authNavigation.reloadTo).toHaveBeenCalledWith('/login')
  })

  it('a 401 from the backend signs the user out', async () => {
    const auth = useAuthStore()
    await auth.login('alice', 'demo')
    await auth.handleUnauthorized()
    expect(auth.isAuthenticated).toBe(false)
    expect(authNavigation.reloadTo).toHaveBeenCalledWith('/login')
  })

  it('a 401 while signed out does nothing (no reload loop on the login page)', async () => {
    const auth = useAuthStore()
    await auth.handleUnauthorized()
    expect(authNavigation.reloadTo).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('setUser sets the current user and the session token', () => {
    const auth = useAuthStore()
    const user = { username: 'alice@example.com', name: 'P', side: 'DE' as const, role: 'Viewer' }
    auth.setUser(user, 'sso-session')
    expect(auth.currentUser).toEqual(user)
    expect(auth.token).toBe('sso-session')
    expect(auth.isAuthenticated).toBe(true)
  })

  it('a user without a session token is not authenticated', () => {
    const auth = useAuthStore()
    auth.currentUser = { username: 'u', name: 'U', side: 'DE', role: 'Viewer' }
    expect(auth.isAuthenticated).toBe(false)
  })

  it('setEmail caches the resolved ERPNext identity on the current user', async () => {
    const auth = useAuthStore()
    await auth.login('alice', 'demo')
    auth.setEmail('alice@example.com')
    expect(auth.currentUser?.email).toBe('alice@example.com')
  })

  it('setEmail is a no-op when nobody is signed in', () => {
    const auth = useAuthStore()
    auth.setEmail('alice@example.com')
    expect(auth.currentUser).toBeNull()
  })

  it('isAdmin is true only when the role is Admin', () => {
    const auth = useAuthStore()
    expect(auth.isAdmin).toBe(false)
    auth.currentUser = { username: 'u', role: 'Admin' } as never
    expect(auth.isAdmin).toBe(true)
    auth.currentUser = { username: 'u', role: 'Developer' } as never
    expect(auth.isAdmin).toBe(false)
  })
})

// A page load in the same tab (a typed URL, a link opened in place, the browser's reload) used to
// sign the person out: the token lived in this store only. The 2026-11 runs had an operator give up
// on the browser for scripts over it ("every navigation signs me out"). The session is now kept for
// the tab, in sessionStorage, which the browser drops with the tab; never in localStorage, which
// every tab and every later visit would share.
describe('the session kept for the tab', () => {
  // A new Pinia is what a page load gives: every store starts again from its state().
  const afterPageLoad = () => {
    setActivePinia(createPinia())
    return useAuthStore()
  }

  it('survives a page load in the same tab', async () => {
    await useAuthStore().login('alice', 'demo')

    const reloaded = afterPageLoad()
    expect(reloaded.isAuthenticated).toBe(true)
    expect(reloaded.token).toBe('session-1')
    expect(reloaded.currentUser?.username).toBe('alice')
  })

  it('is never written to localStorage', async () => {
    await useAuthStore().login('alice', 'demo')

    expect(localStorage.length).toBe(0)
    expect(sessionStorage.getItem(AUTH_SESSION_KEY)).toContain('session-1')
  })

  it('is removed on sign-out, so the next page load is signed out', async () => {
    const auth = useAuthStore()
    await auth.login('alice', 'demo')
    await auth.logout()

    expect(sessionStorage.getItem(AUTH_SESSION_KEY)).toBeNull()
    expect(afterPageLoad().isAuthenticated).toBe(false)
  })

  it('is removed when the backend answers 401', async () => {
    const auth = useAuthStore()
    await auth.login('alice', 'demo')
    await auth.handleUnauthorized()

    expect(afterPageLoad().isAuthenticated).toBe(false)
  })

  it('keeps an SSO sign-in and the email resolved for it', () => {
    const user = { username: 'alice@example.com', name: 'P', side: 'DE' as const, role: 'Viewer' }
    const auth = useAuthStore()
    auth.setUser(user, 'sso-session')
    auth.setEmail('alice@example.com')

    const reloaded = afterPageLoad()
    expect(reloaded.token).toBe('sso-session')
    expect(reloaded.currentUser?.email).toBe('alice@example.com')
  })

  it('reads a stored value it cannot use as signed out', () => {
    for (const stored of [
      '{not json',
      '{"token":"t"}',
      '{"token":7,"currentUser":{"username":"u"}}',
    ]) {
      sessionStorage.setItem(AUTH_SESSION_KEY, stored)
      expect(afterPageLoad().isAuthenticated, stored).toBe(false)
    }
  })

  it('still signs in when the browser refuses storage', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError')
    })
    const auth = useAuthStore()
    await auth.login('alice', 'demo')
    expect(auth.isAuthenticated).toBe(true)
  })
})
