import { Injectable, Logger } from '@nestjs/common'
import { Client } from 'ssh2'
import type { ClientChannel } from 'ssh2'
import type { ConnectionProfile } from './connection-profile'
import type { TerminalCredential } from './credential-store'
import { verifyHostKey } from './host-key'
import type { KnownHostStore } from './known-host-store'
import { HostKeyMismatchError } from './ssh-proxy.port'
import type { OpenResult, SshProxyPort } from './ssh-proxy.port'
import type { SshChannel } from './ssh-channel'
import { resolveAllowedTarget, type Resolver } from './target-policy'

// Real ssh2 PTY proxy (DESIGN-0022 §Backend – "the proxy is swappable"). Opens an interactive
// xterm-256color shell on the remote host, wires up the SshChannel seam, and persists tofu-trusted
// host keys via KnownHostStore. No credentials are ever logged or surfaced.
@Injectable()
export class Ssh2Proxy implements SshProxyPort {
  private readonly logger = new Logger(Ssh2Proxy.name)
  private readonly live = new Map<string, Client>()
  private seq = 0

  constructor(
    private readonly knownHosts: KnownHostStore,
    private readonly connect: () => Client = () => new Client(),
    private readonly resolve?: Resolver,
  ) {}

  async open(profile: ConnectionProfile, credential: TerminalCredential): Promise<OpenResult> {
    const owner = profile.owner
    // Refuses a target outside the policy and returns the address to dial, resolved exactly once.
    const address = await resolveAllowedTarget(
      profile.host,
      profile.port,
      process.env,
      this.resolve,
    )
    const knownKey = await this.knownHosts.get(owner, profile.host)

    const client = this.connect()

    return new Promise<OpenResult>((resolve, reject) => {
      // Captured during hostVerifier; written before 'ready' fires.
      let hostKeyDecision: 'ok' | 'trusted' = 'ok'
      // Track whether reject was already called (e.g. from inside hostVerifier).
      let settled = false

      const fail = (err: unknown) => {
        if (!settled) {
          settled = true
          client.end()
          reject(err)
        }
      }

      // SyncHostFingerprintVerifier: ssh2 hashes the raw key with hostHash and passes a hex string.
      const hostVerifier = (fingerprint: string): boolean => {
        const verdict = verifyHostKey(profile.hostKeyPolicy, knownKey, fingerprint)
        if (verdict.decision === 'mismatch') {
          fail(new HostKeyMismatchError(verdict.reason))
          return false
        }
        if (verdict.decision === 'trusted') {
          hostKeyDecision = 'trusted'
          const now = new Date().toISOString()
          void this.knownHosts.trust(owner, profile.host, fingerprint, now).catch((e) => {
            // Non-fatal: the session still opens (the presented key authenticated it); the trust just
            // won't survive a restart.
            this.logger.warn(`failed to persist trusted host key: ${String(e)}`)
          })
        }
        return true
      }

      client.on('ready', () => {
        client.shell(
          { term: 'xterm-256color' },
          (err: Error | undefined, stream: ClientChannel) => {
            if (err) {
              fail(err)
              return
            }

            const sessionId = `sess-${++this.seq}`
            this.live.set(sessionId, client)

            // Idempotent close-notification: fires exactly once regardless of which
            // source (stream 'close', client 'close', or client 'error') triggers first.
            const closeListeners: Array<() => void> = []
            let channelClosed = false
            const fireClose = () => {
              if (channelClosed) return
              channelClosed = true
              this.live.delete(sessionId)
              for (const l of closeListeners) l()
            }

            stream.on('close', fireClose)
            client.on('close', fireClose)
            client.on('error', fireClose)

            const channel: SshChannel = {
              onData: (listener) => stream.on('data', listener),
              write: (data) => {
                stream.write(data)
              },
              resize: (cols, rows) => {
                // ssh2 setWindow signature: (rows, cols, height, width)
                stream.setWindow(rows, cols, 0, 0)
              },
              onClose: (listener) => closeListeners.push(listener),
              close: () => {
                stream.end()
                client.end()
                fireClose()
              },
            }

            if (!settled) {
              settled = true
              resolve({
                sessionId,
                hostKey: hostKeyDecision,
                banner: `Connected to ${profile.sshUser}@${profile.host}.`,
                channel,
              })
            }
          },
        )
      })

      client.on('error', fail)

      const authCfg =
        credential.kind === 'password'
          ? { password: credential.value }
          : { privateKey: credential.value }

      client.connect({
        host: address,
        port: profile.port,
        username: profile.sshUser,
        hostHash: 'sha256',
        hostVerifier,
        ...authCfg,
      })
    })
  }

  async close(sessionId: string): Promise<void> {
    const c = this.live.get(sessionId)
    if (c) {
      c.end()
      this.live.delete(sessionId)
    }
  }
}
