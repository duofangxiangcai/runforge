import { Injectable } from '@nestjs/common'
import type { TerminalCredential } from './credential-store'
import type { ConnectionProfile } from './connection-profile'
import { verifyHostKey } from './host-key'
import type { SshChannel } from './ssh-channel'

// The **swappable SSH-proxy seam** (DESIGN-0022 §Backend "the proxy is swappable: replacing webssh2
// must not change the profile shape, the page, or the audit contract"). The real binding is webssh2
// (`ssh2` + WebSocket + live PTY) — the stateful deployable REQ-0029 keeps separate. The demo binds
// `MockSshProxy`, which exercises the exact governed lifecycle (host-key verify → open → close) with
// **no network and no model**, so the gate never needs a live server.

export interface OpenResult {
  sessionId: string
  // The host-key decision the proxy made (the service audits a `mismatch` as a refusal).
  hostKey: 'ok' | 'trusted'
  banner: string // greeting written to the terminal on connect (least-privilege shell)
  channel: SshChannel
}

export class HostKeyMismatchError extends Error {}

export const SSH_PROXY = Symbol('SSH_PROXY')

export interface SshProxyPort {
  // Open a PTY against `profile` using the server-side-resolved `credential`. Verifies the host key
  // per the profile policy and **throws `HostKeyMismatchError` on a mismatch** (the service audits the
  // refusal and surfaces a clear "host key mismatch" to the user). The credential is used here and
  // never returned, logged, or echoed.
  open(profile: ConnectionProfile, credential: TerminalCredential): Promise<OpenResult>

  // Dispose a live PTY (explicit close or idle reclaim). Idempotent.
  close(sessionId: string): Promise<void>
}

// In-memory proxy: simulates the connect handshake deterministically. Host keys are derived from the
// host name so a profile pointed at a "tampered" host (one prefixed `mitm-`) trips the mismatch path,
// letting the demo show the refusal end-to-end without a real server. It does NOT authenticate: the
// credential is accepted unseen, so the rejected-credential path is only covered against `Ssh2Proxy`.
@Injectable()
export class MockSshProxy implements SshProxyPort {
  // Out-of-band provisioned keys, per host (a system-wide known_hosts), seeded by `trust`.
  private readonly provisioned = new Map<string, string>()
  // Tofu memory, per (owner, host) like `Ssh2Proxy`'s KnownHostStore: one owner's first sight of a
  // host never vouches for that host to another owner.
  private readonly tofu = new Map<string, string>()
  // Live session → its close notifier, so `close(sessionId)` ends the channel like a real disconnect.
  private readonly live = new Map<string, () => void>()
  private seq = 0

  private presentedKey(host: string): string {
    // A "mitm-" host presents an attacker key that won't match the legitimate one on record.
    return host.startsWith('mitm-') ? `attacker-key-for-${host.slice(5)}` : `host-key-for-${host}`
  }

  // Seed a host's trusted key (mirrors a strict-policy known_hosts entry provisioned out-of-band).
  trust(host: string, key = `host-key-for-${host}`): void {
    this.provisioned.set(host, key)
  }

  async open(profile: ConnectionProfile, _credential: TerminalCredential): Promise<OpenResult> {
    void _credential // never checked here (see the class comment); never surfaced either
    const tofuKey = JSON.stringify([profile.owner, profile.host])
    const known = this.tofu.get(tofuKey) ?? this.provisioned.get(profile.host)
    const presented = this.presentedKey(profile.host)
    const verdict = verifyHostKey(profile.hostKeyPolicy, known, presented)
    if (verdict.decision === 'mismatch') {
      throw new HostKeyMismatchError(verdict.reason)
    }
    if (verdict.decision === 'trusted') {
      this.tofu.set(tofuKey, presented) // tofu: remember on first use
    }
    const sessionId = `sess-${++this.seq}`
    // Same close semantics as `Ssh2Proxy`: listeners fire exactly once, whichever side closes.
    const closeListeners: Array<() => void> = []
    let closed = false
    const fireClose = () => {
      if (closed) return
      closed = true
      this.live.delete(sessionId)
      for (const l of closeListeners) l()
    }
    this.live.set(sessionId, fireClose)
    const channel: SshChannel = {
      onData: () => {},
      write: () => {},
      resize: () => {},
      onClose: (listener) => {
        closeListeners.push(listener)
      },
      close: fireClose,
    }
    return {
      sessionId,
      hostKey: verdict.decision,
      banner: `Connected to ${profile.sshUser}@${profile.host} (least-privilege). Type 'exit' to close.`,
      channel,
    }
  }

  // Like `Ssh2Proxy`, whose `client.end()` reports 'close' on a later tick: the session leaves the
  // live set now and the listeners fire afterwards, so a listener that calls back into
  // `TerminalService.closeSession` finds the session already gone instead of closing it twice.
  async close(sessionId: string): Promise<void> {
    const fireClose = this.live.get(sessionId)
    this.live.delete(sessionId)
    if (fireClose) setImmediate(fireClose)
  }
}
