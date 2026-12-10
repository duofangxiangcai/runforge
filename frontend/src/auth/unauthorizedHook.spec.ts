import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { installUnauthorizedHook } from '@/auth/unauthorizedHook'
import { authNavigation, useAuthStore } from '@/stores/auth'

const USER = { username: 'alice', name: 'A. Example', side: 'CN' as const, role: 'CN Developer' }

// What the backend sends when the SESSION is refused: a 401 whose body says so.
const SESSION_INVALID = {
  statusCode: 401,
  message: 'Authentication required',
  code: 'session-invalid',
}

function respond(status: number, body: unknown = status === 401 ? SESSION_INVALID : {}) {
  return vi.fn(async () => new Response(JSON.stringify(body), { status }))
}

// A session can end on the server (idle timeout, the 24 h cap, a restart) while the page is open.
// Every call after that answers 401, and without this hook each view would show its own error for
// a user who is in fact signed out. One place notices and signs out properly instead.
describe('installUnauthorizedHook', () => {
  let uninstall: (() => void) | undefined

  beforeEach(() => {
    setActivePinia(createPinia())
    vi.spyOn(authNavigation, 'reloadTo').mockImplementation(() => undefined)
  })

  afterEach(() => {
    uninstall?.()
    uninstall = undefined
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('signs out when an API call answers 401 while signed in', async () => {
    vi.stubGlobal('fetch', respond(401))
    uninstall = installUnauthorizedHook()
    useAuthStore().setUser(USER, 'tok')
    const res = await fetch('/api/workflow/runs', { headers: { Authorization: 'Bearer tok' } })
    expect(res.status).toBe(401)
    await vi.waitFor(() => expect(authNavigation.reloadTo).toHaveBeenCalledWith('/login'))
    expect(useAuthStore().token).toBeNull()
  })

  it('leaves a successful call alone', async () => {
    vi.stubGlobal('fetch', respond(200))
    uninstall = installUnauthorizedHook()
    useAuthStore().setUser(USER, 'tok')
    await fetch('/api/workflow/runs')
    expect(authNavigation.reloadTo).not.toHaveBeenCalled()
    expect(useAuthStore().token).toBe('tok')
  })

  it('a 403 is a refusal, not a lost session', async () => {
    vi.stubGlobal('fetch', respond(403))
    uninstall = installUnauthorizedHook()
    useAuthStore().setUser(USER, 'tok')
    await fetch('/api/users')
    expect(authNavigation.reloadTo).not.toHaveBeenCalled()
  })

  // A wrong password is a 401 from the login face itself; that must stay the login form's error
  // and not turn into a page reload.
  it('ignores 401s from the auth endpoints themselves', async () => {
    vi.stubGlobal('fetch', respond(401))
    uninstall = installUnauthorizedHook()
    useAuthStore().setUser(USER, 'tok')
    await fetch('/api/auth/login', { method: 'POST' })
    await fetch('/api/auth/logout', { method: 'POST' })
    await fetch('/api/auth/oidc/complete', { method: 'POST' })
    expect(authNavigation.reloadTo).not.toHaveBeenCalled()
  })

  it('does sign out on a 401 from the Admin account face under /api/auth/', async () => {
    vi.stubGlobal('fetch', respond(401))
    uninstall = installUnauthorizedHook()
    useAuthStore().setUser(USER, 'tok')
    await fetch('/api/auth/accounts')
    await vi.waitFor(() => expect(authNavigation.reloadTo).toHaveBeenCalledWith('/login'))
  })

  it('ignores a 401 from a host other than this app (an upstream link, not our session)', async () => {
    vi.stubGlobal('fetch', respond(401))
    uninstall = installUnauthorizedHook()
    useAuthStore().setUser(USER, 'tok')
    await fetch('https://gitlab.example/api/v4/user')
    expect(authNavigation.reloadTo).not.toHaveBeenCalled()
  })

  it('does nothing while signed out', async () => {
    vi.stubGlobal('fetch', respond(401))
    uninstall = installUnauthorizedHook()
    await fetch('/api/workflow/runs')
    expect(authNavigation.reloadTo).not.toHaveBeenCalled()
  })

  it('handles a Request object as well as a URL string', async () => {
    vi.stubGlobal('fetch', respond(401))
    uninstall = installUnauthorizedHook()
    useAuthStore().setUser(USER, 'tok')
    await fetch(new Request(`${window.location.origin}/api/kb/search`))
    await vi.waitFor(() => expect(authNavigation.reloadTo).toHaveBeenCalledWith('/login'))
  })

  // A 401 that is not about the session (a route's own refusal, an account without a member row on
  // an older backend) must not sign anybody out: that was a login loop on every page load.
  it('ignores a 401 that does not say the session is gone', async () => {
    vi.stubGlobal(
      'fetch',
      respond(401, { statusCode: 401, message: 'No workbench account for this identity' }),
    )
    uninstall = installUnauthorizedHook()
    useAuthStore().setUser(USER, 'tok')
    const res = await fetch('/api/notifications/count')
    expect(res.status).toBe(401)
    await new Promise((r) => setTimeout(r, 0))
    expect(authNavigation.reloadTo).not.toHaveBeenCalled()
    expect(useAuthStore().token).toBe('tok')
  })

  it('ignores a 401 whose body is not JSON', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Unauthorized', { status: 401 })),
    )
    uninstall = installUnauthorizedHook()
    useAuthStore().setUser(USER, 'tok')
    await fetch('/api/workflow/runs')
    await new Promise((r) => setTimeout(r, 0))
    expect(authNavigation.reloadTo).not.toHaveBeenCalled()
  })

  it('hands the caller a body it can still read', async () => {
    vi.stubGlobal('fetch', respond(401))
    uninstall = installUnauthorizedHook()
    useAuthStore().setUser(USER, 'tok')
    const res = await fetch('/api/workflow/runs')
    await expect(res.json()).resolves.toMatchObject({ code: 'session-invalid' })
  })
})
