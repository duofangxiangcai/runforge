import { defineStore } from 'pinia'
import { newRequestId } from '@/logs/requestId'
import { authProvider, type AuthUser } from '@/auth/authProvider'
import { ADMIN_ROLE } from '@/auth/roles'

interface AuthState {
  currentUser: AuthUser | null
  // The bearer of the server-side session the backend opened at sign-in. Kept for this tab (see
  // `AUTH_SESSION_KEY`), so a page load does not sign the person out; the session itself still ends
  // on the server at its idle timeout or absolute cap, and the next call then answers 401.
  token: string | null
}

// Where the session of this tab is kept: sessionStorage, which belongs to the tab, and never
// localStorage, which every tab and every later visit would share. Belonging to the tab is not
// "gone with it": a browser that restores the last session (or a tab reopened with Ctrl+Shift+T)
// restores the tab's sessionStorage too, so a session survives until the server ends it (idle
// timeout, absolute cap) or the person signs out. A duplicated tab gets a copy. Held only in this
// store, a page load in the same tab (a typed URL, a link opened in place, a reload) signed the person
// out, and the 2026-11 runs had an operator drive the workbench by scripts for it. A script running on
// this page could read the store as easily as this key, so keeping it here adds no exposure to one;
// the demo era's "a reload signs out" (REQ-0027) was a mock without a server-side session.
export const AUTH_SESSION_KEY = 'aiwb.session'

function storedSession(): AuthState {
  const none: AuthState = { currentUser: null, token: null }
  try {
    const raw = sessionStorage.getItem(AUTH_SESSION_KEY)
    if (raw === null) return none
    const parsed = JSON.parse(raw) as Partial<AuthState> | null
    const user = parsed?.currentUser
    if (typeof parsed?.token !== 'string' || typeof user?.username !== 'string') return none
    return { currentUser: user, token: parsed.token }
  } catch {
    return none
  }
}

// Best effort both ways: a browser that refuses storage (a private window, a full quota) keeps the
// sign-in for this page, as before.
function keepSession(state: AuthState): void {
  try {
    if (state.token === null || state.currentUser === null)
      sessionStorage.removeItem(AUTH_SESSION_KEY)
    else sessionStorage.setItem(AUTH_SESSION_KEY, JSON.stringify(state))
  } catch {
    // Signed in for this page only.
  }
}

// Where a sign-out lands. A FULL page load rather than a router push: it is what drops every other
// store, the terminal and debug-terminal WebSockets and the notification stream, none of which a
// client-side navigation would close. A seam so specs can observe it (jsdom cannot navigate).
export const authNavigation = {
  reloadTo(path: string): void {
    window.location.assign(path)
  },
}

export const useAuthStore = defineStore('auth', {
  state: (): AuthState => storedSession(),

  getters: {
    isAuthenticated: (s): boolean => s.currentUser !== null && s.token !== null,
    // The single place the UI decides "is this user an admin"; the backend enforces every such gate
    // itself, so this is only the outer layer of defence in depth.
    isAdmin: (s): boolean => s.currentUser?.role === ADMIN_ROLE,
    // A second name for the same criterion, used by the KPI cards (coverage refresh).
    isAiOpsRole(): boolean {
      return this.isAdmin
    },
  },

  actions: {
    async login(username: string, password: string) {
      const result = await authProvider.authenticate({ username, password })
      if (result.ok) {
        this.currentUser = result.user
        this.token = result.token
        keepSession(this.$state)
      }
      return result
    },

    // Revoke the session on the backend, forget everything held here, and reload onto /login. The
    // backend call is best effort: an unreachable backend must not keep anyone signed in locally,
    // and the session then still ends at its idle timeout.
    async logout() {
      const token = this.token
      this.currentUser = null
      this.token = null
      keepSession(this.$state)
      if (token) {
        try {
          await fetch('/api/auth/logout', {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'x-request-id': newRequestId() },
          })
        } catch {
          // Already signed out locally; nothing further to do.
        }
      }
      authNavigation.reloadTo('/login')
    },

    // An API call answered 401: the session ended on the server (idle timeout, the absolute cap, a
    // restart, a logout elsewhere). Sign out properly instead of leaving a UI whose every call fails.
    // Signed out already, there is nothing to do, which is also what keeps the login page from
    // reloading itself in a loop.
    async handleUnauthorized() {
      if (this.token === null) return
      await this.logout()
    },

    // Set the signed-in user and the session token directly (the SSO landing, after redeeming the
    // ticket, which is when the backend opens the session).
    setUser(user: AuthUser, token: string) {
      this.currentUser = user
      this.token = token
      keepSession(this.$state)
    },

    // Caches the resolved ERPNext identity (an email) on the current user — see relay's whoAmI().
    // A no-op if nobody is signed in.
    setEmail(email: string) {
      if (!this.currentUser) return
      this.currentUser.email = email
      keepSession(this.$state)
    },
  },
})
