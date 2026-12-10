import {
  HostKeyMismatchError,
  SessionLimitError,
  type ConnectionProfile,
  type LineSession,
  type ProfileDraft,
  type StoreCredentialInput,
  type TabTarget,
  type TerminalService,
  type TerminalSession,
} from './contract'
import { newMockFs, runCommand, type MockFs } from './mockShell'
import { fallbackT, type T } from './translate'

// The in-session mock provider — the demo default (DESIGN-0022, mock-first). It holds the owner's
// profiles in memory, stores credentials by ref (never echoing a secret), and opens **simulated**
// sessions: the `'mock'` target runs the Mock FS interpreter; a profile target runs a line-echoing
// SSH-like shell after a simulated host-key verification. No network, no PTY, no model — the real
// webssh2 transport stays behind the seam. Host-key + session-cap refusals are reproduced so the page
// can show those states offline.

const PER_USER_LIMIT = 3

class MockFsSession implements LineSession {
  readonly kind = 'line' as const
  closed = false
  private fs: MockFs
  constructor(
    public readonly sessionId: string,
    public readonly banner: string,
    private readonly t: T,
  ) {
    this.fs = newMockFs(t)
  }

  write(line: string): string {
    if (this.closed) return ''
    const result = runCommand(this.fs, line, this.t)
    this.fs = result.fs
    if (result.cleared) return '\x1b[2J\x1b[H'
    if (result.exit) this.close()
    return result.output
  }

  close(): void {
    this.closed = true
  }
}

class SimulatedSshSession implements LineSession {
  readonly kind = 'line' as const
  closed = false
  constructor(
    public readonly sessionId: string,
    public readonly banner: string,
    private readonly profile: ConnectionProfile,
    private readonly t: T,
  ) {}

  // A least-privilege shell stand-in: a small, safe command set; everything else echoes. The real
  // interactive byte stream is the webssh2 WebSocket (behind the seam).
  write(line: string): string {
    if (this.closed) return ''
    const trimmed = line.trim()
    if (trimmed === 'exit' || trimmed === 'logout') {
      this.close()
      return 'logout'
    }
    if (trimmed === 'whoami') return this.profile.sshUser
    if (trimmed === 'hostname') return this.profile.host
    if (trimmed === 'pwd') return `/home/${this.profile.sshUser}`
    if (trimmed === '') return ''
    return this.t('terminal.mock.simulated', { line: trimmed })
  }

  close(): void {
    this.closed = true
  }
}

export class MockTerminalService implements TerminalService {
  private readonly profiles: ConnectionProfile[] = []
  private readonly credentials = new Set<string>()
  private readonly knownHosts = new Set<string>(['build01.example.com'])
  private activeSessions = 0
  private seq = 0

  constructor(private readonly t: T = fallbackT) {
    // Seed the same two demo profiles as the backend: a trusted server + a strict host with no key on
    // record (so a connect attempt shows the host-key refusal).
    this.credentials.add('ssh-build01')
    this.credentials.add('ssh-staging')
    this.profiles.push(
      this.seed(
        this.t('terminal.mock.profileBuild'),
        'build01.example.com',
        'ci',
        'ssh-build01',
        'strict',
      ),
      this.seed(
        this.t('terminal.mock.profileStaging'),
        'staging.example.com',
        'deploy',
        'ssh-staging',
        'strict',
      ),
    )
  }

  private seed(
    label: string,
    host: string,
    sshUser: string,
    authRef: string,
    hostKeyPolicy: ConnectionProfile['hostKeyPolicy'],
  ): ConnectionProfile {
    return {
      id: `prof-${++this.seq}`,
      label,
      host,
      port: 22,
      sshUser,
      authMethod: 'key',
      authRef,
      hostKeyPolicy,
    }
  }

  async listProfiles(): Promise<ConnectionProfile[]> {
    return this.profiles.map((p) => ({ ...p }))
  }

  async createProfile(draft: ProfileDraft): Promise<ConnectionProfile> {
    // The generated id goes last, so an `id` on the incoming object can never replace it.
    const profile: ConnectionProfile = { ...draft, id: `prof-${++this.seq}` }
    this.profiles.push(profile)
    return { ...profile }
  }

  async updateProfile(id: string, draft: ProfileDraft): Promise<ConnectionProfile> {
    const index = this.profiles.findIndex((p) => p.id === id)
    if (index === -1) throw new Error(this.t('terminal.mock.profileNotFound', { id }))
    this.profiles[index] = { ...this.profiles[index], ...draft, id }
    return { ...this.profiles[index] }
  }

  // An unknown id rejects, as in updateProfile and as the backend answers 404.
  async deleteProfile(id: string): Promise<void> {
    const index = this.profiles.findIndex((p) => p.id === id)
    if (index === -1) throw new Error(this.t('terminal.mock.profileNotFound', { id }))
    this.profiles.splice(index, 1)
  }

  async storeCredential(input: StoreCredentialInput): Promise<{ authRef: string }> {
    // The secret stays here only as "provisioned" (we never keep its value in the demo); a profile
    // binds the ref, and the value is never returned.
    this.credentials.add(input.authRef)
    return { authRef: input.authRef }
  }

  async openSession(target: TabTarget): Promise<TerminalSession> {
    if (this.activeSessions >= PER_USER_LIMIT) {
      throw new SessionLimitError(this.t('terminal.mock.sessionLimit'))
    }

    if (target === 'mock') {
      this.activeSessions++
      return this.track(
        new MockFsSession(`mock-${++this.seq}`, this.t('terminal.mock.banner'), this.t),
      )
    }

    const profile = this.profiles.find((p) => p.id === target)
    if (!profile) throw new Error(this.t('terminal.mock.profileNotFound', { id: target }))
    // Like the backend, a profile bound to an authRef nothing ever provisioned cannot connect.
    if (!this.credentials.has(profile.authRef)) {
      throw new Error(this.t('terminal.mock.credentialMissing', { authRef: profile.authRef }))
    }

    // Simulated host-key verification (mirrors the backend): a strict policy refuses a host with no
    // key on record; tofu trusts on first use.
    const known = this.knownHosts.has(profile.host)
    if (!known && profile.hostKeyPolicy === 'strict') {
      throw new HostKeyMismatchError(this.t('terminal.mock.hostKeyUnknown', { host: profile.host }))
    }
    if (!known) this.knownHosts.add(profile.host) // tofu

    this.activeSessions++
    const banner = this.t('terminal.mock.bannerSsh', {
      user: profile.sshUser,
      host: profile.host,
    })
    return this.track(new SimulatedSshSession(`sess-${++this.seq}`, banner, profile, this.t))
  }

  private track<T extends TerminalSession>(session: T): T {
    const realClose = session.close.bind(session)
    session.close = () => {
      if (!session.closed) this.activeSessions = Math.max(0, this.activeSessions - 1)
      realClose()
    }
    return session
  }
}
