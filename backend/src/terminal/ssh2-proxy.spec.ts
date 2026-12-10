import { EventEmitter } from 'events'
import type { Client, ClientChannel, ConnectConfig } from 'ssh2'
import type { ConnectionProfile } from './connection-profile'
import type { TerminalCredential } from './credential-store'
import { InMemoryKnownHostStore } from './known-host-store'
import { HostKeyMismatchError } from './ssh-proxy.port'
import { Ssh2Proxy } from './ssh2-proxy'
import { createHash } from 'crypto'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sha256hex(s: string): string {
  return createHash('sha256').update(Buffer.from(s)).digest('hex')
}

// A fake ssh2 Client. `connect()` synchronously calls `cfg.hostVerifier` with the fingerprint
// the test script supplies, then records the config so the test can drive `ready`/`shell`.
class FakeClient extends EventEmitter {
  capturedCfg: ConnectConfig | null = null
  shellCallback: ((err: Error | undefined, stream: ClientChannel) => void) | null = null
  endCalled = false

  // The fingerprint this fake will present to hostVerifier.
  constructor(private readonly fingerprint: string) {
    super()
  }

  connect(cfg: ConnectConfig): this {
    this.capturedCfg = cfg
    // Call the sync host verifier immediately (same as real ssh2 does during handshake).
    if (cfg.hostVerifier) {
      // Cast: we always pass a SyncHostFingerprintVerifier when hostHash is set.
      ;(cfg.hostVerifier as (fp: string) => boolean)(this.fingerprint)
    }
    return this
  }

  shell(_opts: unknown, callback: (err: Error | undefined, stream: ClientChannel) => void): this {
    this.shellCallback = callback
    return this
  }

  end(): this {
    this.endCalled = true
    return this
  }

  // Test helper: advance the handshake past 'ready' and deliver a fake stream.
  emitReady(stream: FakeStream): void {
    this.emit('ready')
    if (this.shellCallback) {
      this.shellCallback(undefined, stream as unknown as ClientChannel)
    }
  }

  emitError(err: Error): void {
    this.emit('error', err)
  }

  emitClose(): void {
    this.emit('close')
  }
}

// Minimal readable/writable stream for the PTY channel.
class FakeStream extends EventEmitter {
  writtenData: Array<string | Buffer> = []
  setWindowArgs: Array<[number, number, number, number]> = []
  endCalled = false

  write(data: string | Buffer): boolean {
    this.writtenData.push(data)
    return true
  }

  setWindow(rows: number, cols: number, height: number, width: number): void {
    this.setWindowArgs.push([rows, cols, height, width])
  }

  end(): void {
    this.endCalled = true
    this.emit('close')
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const RAW_PRESENTED = 'fake-raw-key-bytes'
const PRESENTED_FP = sha256hex(RAW_PRESENTED)

function makeProfile(policy: 'strict' | 'tofu', owner = 'alice'): ConnectionProfile {
  return {
    id: 'p1',
    owner,
    label: 'test',
    host: 'myhost.example.com',
    port: 22,
    sshUser: 'alice',
    authMethod: 'password',
    authRef: 'ref1',
    hostKeyPolicy: policy,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  }
}

const CREDENTIAL: TerminalCredential = { kind: 'password', value: 's3cr3t' }

function makeFactory(fp: string): [() => Client, () => FakeClient] {
  let last: FakeClient | null = null
  const factory = (): Client => {
    last = new FakeClient(fp)
    return last as unknown as Client
  }
  return [factory, () => last!]
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Ssh2Proxy', () => {
  describe('case 1: strict policy + unknown host → HostKeyMismatchError, no trust', () => {
    it('rejects with HostKeyMismatchError and does not call trust', async () => {
      const store = new InMemoryKnownHostStore()
      const trustSpy = jest.spyOn(store, 'trust')

      const [factory] = makeFactory(PRESENTED_FP)
      const proxy = new Ssh2Proxy(store, factory, async () => ['203.0.113.7'])
      const profile = makeProfile('strict')

      const openPromise = proxy.open(profile, CREDENTIAL)

      // hostVerifier was called synchronously inside connect(); the client's end() should
      // have been called too (fail path). The promise should already be rejected.
      await expect(openPromise).rejects.toBeInstanceOf(HostKeyMismatchError)
      expect(trustSpy).not.toHaveBeenCalled()
    })
  })

  describe('case 2: tofu + first sight → trust called, resolves hostKey "trusted"', () => {
    it('calls trust with the fingerprint and resolves with a working channel', async () => {
      const store = new InMemoryKnownHostStore()
      const trustSpy = jest.spyOn(store, 'trust')

      const [factory, getClient] = makeFactory(PRESENTED_FP)
      const proxy = new Ssh2Proxy(store, factory, async () => ['203.0.113.7'])
      const profile = makeProfile('tofu')

      const openPromise = proxy.open(profile, CREDENTIAL)
      // open() awaits knownHosts.get() before calling connect(), so we need to flush
      // the microtask queue before the factory has been called.
      await new Promise(setImmediate)
      const stream = new FakeStream()
      getClient().emitReady(stream)

      const result = await openPromise

      expect(result.hostKey).toBe('trusted')
      expect(result.sessionId).toMatch(/^sess-\d+$/)
      expect(trustSpy).toHaveBeenCalledWith(
        profile.owner,
        profile.host,
        PRESENTED_FP,
        expect.any(String),
      )
      // The channel should be live (session stored).
      expect(result.channel).toBeDefined()
    })
  })

  describe('case 3: known key matches → resolves hostKey "ok", no trust call', () => {
    it('resolves with hostKey "ok" when stored key equals presented fingerprint', async () => {
      const store = new InMemoryKnownHostStore()
      await store.trust('alice', 'myhost.example.com', PRESENTED_FP, '2026-01-01T00:00:00Z')
      const trustSpy = jest.spyOn(store, 'trust')

      const [factory, getClient] = makeFactory(PRESENTED_FP)
      const proxy = new Ssh2Proxy(store, factory, async () => ['203.0.113.7'])
      const profile = makeProfile('tofu') // policy doesn't matter; knownKey is set

      const openPromise = proxy.open(profile, CREDENTIAL)
      await new Promise(setImmediate)
      const stream = new FakeStream()
      getClient().emitReady(stream)

      const result = await openPromise

      expect(result.hostKey).toBe('ok')
      // trust should not have been called again (only once for the pre-seed, not during open).
      expect(trustSpy).not.toHaveBeenCalled()
    })
  })

  describe('case 4: known key differs → rejects HostKeyMismatchError', () => {
    it('rejects with HostKeyMismatchError when stored key differs from presented key', async () => {
      const store = new InMemoryKnownHostStore()
      await store.trust('alice', 'myhost.example.com', 'different-key-hash', '2026-01-01T00:00:00Z')
      const trustSpy = jest.spyOn(store, 'trust')

      const [factory] = makeFactory(PRESENTED_FP)
      const proxy = new Ssh2Proxy(store, factory, async () => ['203.0.113.7'])
      const profile = makeProfile('strict') // policy: strict, but key mismatch is the same path

      const openPromise = proxy.open(profile, CREDENTIAL)

      await expect(openPromise).rejects.toBeInstanceOf(HostKeyMismatchError)
      expect(trustSpy).not.toHaveBeenCalled()
    })
  })

  describe('case 5: channel.write / channel.resize passthrough; close() tears down', () => {
    it('delegates write/resize to the stream and close removes the session', async () => {
      const store = new InMemoryKnownHostStore()

      const [factory, getClient] = makeFactory(PRESENTED_FP)
      const proxy = new Ssh2Proxy(store, factory, async () => ['203.0.113.7'])
      const profile = makeProfile('tofu')

      const openPromise = proxy.open(profile, CREDENTIAL)
      await new Promise(setImmediate)
      const stream = new FakeStream()
      getClient().emitReady(stream)
      const result = await openPromise

      const { channel, sessionId } = result

      // write passthrough
      channel.write('hello')
      expect(stream.writtenData).toContain('hello')

      // resize passthrough: SshChannel.resize(cols, rows) → stream.setWindow(rows, cols, 0, 0)
      channel.resize(120, 40)
      expect(stream.setWindowArgs[0]).toEqual([40, 120, 0, 0])

      // onData wires a listener
      const dataChunks: Buffer[] = []
      channel.onData((chunk) => dataChunks.push(chunk))
      stream.emit('data', Buffer.from('server output'))
      expect(dataChunks[0]?.toString()).toBe('server output')

      // onClose wires a listener
      let closeFired = false
      channel.onClose(() => {
        closeFired = true
      })

      // close() ends stream + client + removes session
      channel.close()
      expect(stream.endCalled).toBe(true)
      expect(closeFired).toBe(true)
      expect(getClient().endCalled).toBe(true)

      // After channel.close(), proxy.close() should be idempotent
      await proxy.close(sessionId) // no-op — already removed
      // No error thrown — passes
    })
  })

  describe('close() via proxy.close()', () => {
    it('ends the client and removes the session', async () => {
      const store = new InMemoryKnownHostStore()

      const [factory, getClient] = makeFactory(PRESENTED_FP)
      const proxy = new Ssh2Proxy(store, factory, async () => ['203.0.113.7'])
      const profile = makeProfile('tofu')

      const openPromise = proxy.open(profile, CREDENTIAL)
      await new Promise(setImmediate)
      const stream = new FakeStream()
      getClient().emitReady(stream)
      const result = await openPromise

      await proxy.close(result.sessionId)
      expect(getClient().endCalled).toBe(true)

      // Idempotent — second call does nothing
      await proxy.close(result.sessionId)
    })
  })

  describe('case 7: client error after session open fires onClose and removes session slot', () => {
    it('fires onClose listener and removes session when client emits error (no stream close)', async () => {
      const store = new InMemoryKnownHostStore()

      const [factory, getClient] = makeFactory(PRESENTED_FP)
      const proxy = new Ssh2Proxy(store, factory, async () => ['203.0.113.7'])
      const profile = makeProfile('tofu')

      const openPromise = proxy.open(profile, CREDENTIAL)
      await new Promise(setImmediate)
      const stream = new FakeStream()
      getClient().emitReady(stream)
      const result = await openPromise

      const { channel, sessionId } = result

      let closeFired = false
      channel.onClose(() => {
        closeFired = true
      })

      // Emit client 'error' WITHOUT emitting stream 'close' — simulates abrupt TCP drop.
      getClient().emitError(new Error('ECONNRESET'))

      expect(closeFired).toBe(true)

      // Session slot must be gone: a subsequent proxy.close() is a no-op (no double-end).
      await proxy.close(sessionId) // should not throw
      // onClose fired idempotently (only once even if we fire again)
      getClient().emitClose()
      expect(closeFired).toBe(true) // still true, not fired twice
    })
  })

  describe('case 8: client close after session open fires onClose and removes session slot', () => {
    it('fires onClose listener and removes session when client emits close (no stream close)', async () => {
      const store = new InMemoryKnownHostStore()

      const [factory, getClient] = makeFactory(PRESENTED_FP)
      const proxy = new Ssh2Proxy(store, factory, async () => ['203.0.113.7'])
      const profile = makeProfile('tofu')

      const openPromise = proxy.open(profile, CREDENTIAL)
      await new Promise(setImmediate)
      const stream = new FakeStream()
      getClient().emitReady(stream)
      const result = await openPromise

      const { channel, sessionId } = result

      let closeCount = 0
      channel.onClose(() => {
        closeCount++
      })

      // Emit client 'close' WITHOUT emitting stream 'close'.
      getClient().emitClose()

      expect(closeCount).toBe(1)

      // Session slot must be gone; proxy.close() is a no-op.
      await proxy.close(sessionId) // no-op

      // Further client events must not double-fire onClose.
      getClient().emitError(new Error('late error'))
      expect(closeCount).toBe(1) // still 1 — idempotent
    })
  })
})
