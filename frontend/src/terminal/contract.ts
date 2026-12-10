// The terminal contract every consumer codes against (DESIGN-0022). The page reuses an xterm terminal
// and chooses, **per tab**, a connection target: the local **Mock FS** (the REQ-0002 demo target) or a
// saved **connection profile** (a real server, over the governed SSH proxy). The demo binds an
// in-session **mock provider**; the real path binds a **fetch provider** to the governed `/api/terminal`
// BFF + the swappable webssh2 proxy. Same interface, swap by config.
//
// A profile **never holds a credential** — only an opaque `authRef`. A secret is set out-of-band via
// `storeCredential` (which yields the `authRef`); the form binds the ref and never shows a secret back.

export type AuthMethod = 'password' | 'key'
export const AUTH_METHODS: AuthMethod[] = ['password', 'key']

export type HostKeyPolicy = 'strict' | 'tofu'
export const HOST_KEY_POLICIES: HostKeyPolicy[] = ['strict', 'tofu']

export interface ConnectionProfile {
  id: string
  label: string
  host: string
  port: number
  sshUser: string
  authMethod: AuthMethod
  authRef: string
  hostKeyPolicy: HostKeyPolicy
}

// What the settings form sends to create/update a profile (no credential — `authRef` only).
export interface ProfileDraft {
  label: string
  host: string
  port: number
  sshUser: string
  authMethod: AuthMethod
  authRef: string
  hostKeyPolicy: HostKeyPolicy
}

// The caller names the `authRef`; the server stores the secret under it and echoes the same ref back,
// so the returned ref is the one to bind. A ref belongs to whoever first stored it: storing it again
// replaces that owner's secret, and another user's attempt is refused (403). `kind` should match the
// profile's `authMethod`: the server stores anything other than 'password' as a key.
export interface StoreCredentialInput {
  authRef: string
  value: string
  kind?: AuthMethod
}

// A per-tab connection target: `'mock'` (local Mock FS) or a saved profile id (a real server).
export type TabTarget = 'mock' | (string & {})

// Base fields shared by every session kind.
export interface BaseSession {
  sessionId: string
  banner: string
  close(): void
  readonly closed: boolean
}

// A live, line-oriented terminal session. Mock-first the byte stream is line-buffered (the composable
// echoes keystrokes locally and submits a line on Enter); the real path swaps a char-stream WebSocket
// to webssh2 behind this same handle (deferred behind the seam). `write` returns the output to render.
export interface LineSession extends BaseSession {
  kind: 'line'
  write(line: string): string
}

// A character-stream WebSocket session that bridges the server PTY to xterm: server text/bytes →
// onData, keystrokes → send, xterm resize → resize.
export interface StreamSession extends BaseSession {
  kind: 'stream'
  send(data: string): void
  onData(listener: (chunk: string) => void): void
  // Fires once when the underlying socket closes (remote exit / network drop / explicit close).
  onClose(listener: () => void): void
  resize(cols: number, rows: number): void
  // How many other people are on this same session. The debug terminal is multi-viewer; the SSH path
  // never sends this frame, so the value stays 0.
  readonly viewers: number
  onViewers(listener: (count: number) => void): void
}

export type TerminalSession = LineSession | StreamSession

// Thrown by `openSession` when host-key verification fails (the MITM refusal) — the view renders the
// clear "host key mismatch" state and never silently connects.
export class HostKeyMismatchError extends Error {
  override name = 'HostKeyMismatchError'
}
// Thrown when the per-user / global session cap is hit.
export class SessionLimitError extends Error {
  override name = 'SessionLimitError'
}

export interface TerminalService {
  listProfiles(): Promise<ConnectionProfile[]>
  createProfile(draft: ProfileDraft): Promise<ConnectionProfile>
  updateProfile(id: string, draft: ProfileDraft): Promise<ConnectionProfile>
  deleteProfile(id: string): Promise<void>
  // Store a credential out-of-band; returns only the (non-secret) authRef the profile binds.
  storeCredential(input: StoreCredentialInput): Promise<{ authRef: string }>
  // Open a governed session against a target. Rejects with HostKeyMismatchError / SessionLimitError.
  openSession(target: TabTarget): Promise<TerminalSession>
}
