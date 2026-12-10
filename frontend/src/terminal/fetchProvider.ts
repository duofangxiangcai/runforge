import type {
  ConnectionProfile,
  ProfileDraft,
  StoreCredentialInput,
  TabTarget,
  TerminalService,
} from './contract'
import { openWsSession } from './wsSession'
import { apiFetch, readRequiredJson } from '@/api'
import { fetchStreamTicket } from '@/auth/streamTicket'
import { fallbackT, type T } from './translate'

// The real seam: a fetch provider over the governed `/api/terminal` BFF (DESIGN-0022 §Backend). Profile
// CRUD + credential custody + the governed session open/close ride the envelope (auth + audit). The
// **interactive byte stream is a WebSocket upgrade to the swappable webssh2 proxy** — openWsSession
// bridges the PTY stream to xterm (server text/bytes → onData, keystrokes → send, resize → resize).

export function createFetchTerminalService(
  token: () => string | null,
  t: T = fallbackT,
): TerminalService {
  const base = '/api/terminal'

  // Every route declares a non-optional return type, so an empty body on a 2xx other than 204/205
  // is a malformed answer (readRequiredJson), not "no content". No REST route opens a session, so a
  // host-key or session-limit refusal can only arrive on the stream (wsSession's mapError); matching
  // those phrases here could only misclassify a profile or credential error.
  async function call<T>(path: string, method?: string, body?: unknown): Promise<T> {
    const res = await apiFetch<Response>(`${base}${path}`, {
      method,
      body,
      token,
      parse: 'response',
    })
    return await readRequiredJson<T>(res)
  }

  return {
    listProfiles: () => call<ConnectionProfile[]>('/profiles'),
    createProfile: (draft: ProfileDraft) => call<ConnectionProfile>('/profiles', 'POST', draft),
    updateProfile: (id: string, draft: ProfileDraft) =>
      call<ConnectionProfile>(`/profiles/${id}`, 'PUT', draft),
    async deleteProfile(id: string) {
      await call(`/profiles/${id}`, 'DELETE')
    },
    storeCredential: (input: StoreCredentialInput) =>
      call<{ authRef: string }>('/credentials', 'POST', input),
    async openSession(target: TabTarget) {
      if (target === 'mock') {
        throw new Error(t('terminal.fetch.mockOnly'))
      }
      // A one-time ticket in the URL, fetched for this connection only; never the session bearer.
      const bearer = token()
      if (!bearer) throw new Error(t('terminal.fetch.signInRequired'))
      const ticket = await fetchStreamTicket(bearer, 'terminal')
      const proto = location.protocol === 'https:' ? 'wss' : 'ws'
      const url = `${proto}://${location.host}/api/terminal/stream?ticket=${encodeURIComponent(ticket)}&profileId=${encodeURIComponent(target)}`
      return openWsSession(url, {}, t)
    },
  }
}
