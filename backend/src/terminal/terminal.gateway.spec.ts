import type { WebSocket } from 'ws'
import { AuthService } from '../core/governance/auth.service'
import type { Identity } from '../core/governance/identity'
import type { SshChannel } from './ssh-channel'
import { TERMINAL_IDLE_TIMEOUT_MS } from './session-limits'
import { Logger } from '@nestjs/common'
import {
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  MAX_SEND_BUFFER_BYTES,
  TerminalGateway,
  type TerminalGatewayTiming,
} from './terminal.gateway'
import type { OpenSessionResult } from './terminal.service'
import { TerminalService } from './terminal.service'

// ---------------------------------------------------------------------------
// FakeSocket — records send payloads and close(code) calls; lets tests emit
// 'message' and 'close' events; exposes readyState / OPEN constants.
// ---------------------------------------------------------------------------
type Listener = (...args: unknown[]) => void

class FakeSocket {
  readonly OPEN = 1
  readonly CLOSING = 2
  readonly CLOSED = 3
  readyState: number = 1 // OPEN
  bufferedAmount = 0

  sent: Array<string | Buffer> = []
  closedWith: number | undefined
  pings = 0
  terminated = false
  // When true, every ping is answered with a pong right away, like a live browser.
  autoPong = false

  private listeners: Map<string, Listener[]> = new Map()

  send(data: string | Buffer): void {
    if (this.readyState === this.OPEN) this.sent.push(data)
  }

  close(code?: number): void {
    this.closedWith = code
    this.readyState = this.CLOSED
  }

  ping(): void {
    this.pings++
    if (this.autoPong) this.emitPong()
  }

  terminate(): void {
    this.terminated = true
    this.readyState = this.CLOSED
  }

  emitPong(): void {
    for (const l of this.listeners.get('pong') ?? []) l(Buffer.alloc(0))
  }

  on(event: string, listener: Listener): this {
    const existing = this.listeners.get(event) ?? []
    this.listeners.set(event, [...existing, listener])
    return this
  }

  // Emit a 'message' event as ws does: (data: RawData, isBinary: boolean)
  emitMessage(data: string | Buffer): void {
    const listeners = this.listeners.get('message') ?? []
    for (const l of listeners) l(data, false)
  }

  emitError(err: Error): void {
    for (const l of this.listeners.get('error') ?? []) l(err)
  }

  listenerCount(event: string): number {
    return (this.listeners.get(event) ?? []).length
  }

  // Emit a 'close' event (no args needed for teardown path)
  emitClose(): void {
    const listeners = this.listeners.get('close') ?? []
    for (const l of listeners) l(1000, Buffer.alloc(0))
  }
}

// ---------------------------------------------------------------------------
// FakeChannel — controllable SshChannel stub
// ---------------------------------------------------------------------------
class FakeChannel implements SshChannel {
  private dataListeners: Array<(chunk: Buffer) => void> = []
  private closeListeners: Array<() => void> = []

  written: string[] = []
  resized: Array<{ cols: number; rows: number }> = []
  closeCalled = false

  onData(listener: (chunk: Buffer) => void): void {
    this.dataListeners.push(listener)
  }

  write(data: string | Buffer): void {
    this.written.push(String(data))
  }

  resize(cols: number, rows: number): void {
    this.resized.push({ cols, rows })
  }

  onClose(listener: () => void): void {
    this.closeListeners.push(listener)
  }

  close(): void {
    this.closeCalled = true
  }

  // Helpers to drive from tests
  pushData(chunk: Buffer): void {
    for (const l of this.dataListeners) l(chunk)
  }

  triggerClose(): void {
    for (const l of this.closeListeners) l()
  }
}

// ---------------------------------------------------------------------------
// Test doubles for Auth + Terminal services
// ---------------------------------------------------------------------------
function makeAuthStub(resolve: () => Identity): Pick<AuthService, 'redeemStreamTicket'> {
  return { redeemStreamTicket: (_token?: string) => resolve() }
}

function makeTerminalStub(overrides?: {
  openSession?: (identity: Identity, profileId: string) => Promise<OpenSessionResult>
  takeChannel?: (identity: Identity, sessionId: string) => SshChannel | undefined
  closeSession?: (identity: Identity, sessionId: string) => Promise<void>
}): Pick<TerminalService, 'openSession' | 'takeChannel' | 'closeSession'> {
  return {
    openSession: overrides?.openSession ?? jest.fn(),
    takeChannel: overrides?.takeChannel ?? jest.fn().mockReturnValue(undefined),
    closeSession: overrides?.closeSession ?? jest.fn().mockResolvedValue(undefined),
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function buildGateway(
  auth: Pick<AuthService, 'redeemStreamTicket'>,
  terminal: Pick<TerminalService, 'openSession' | 'takeChannel' | 'closeSession'>,
  timing?: TerminalGatewayTiming,
): TerminalGateway {
  return new TerminalGateway(auth as AuthService, terminal as TerminalService, timing)
}

const HUMAN: Identity = { username: 'alice', role: 'DE Developer' }
const AGENT: Identity = { username: 'alice', role: 'DE Developer', via: 'agent' }

function defaultTerminal(channel: FakeChannel = new FakeChannel()): {
  channel: FakeChannel
  stub: Pick<TerminalService, 'openSession' | 'takeChannel' | 'closeSession'>
} {
  const stub = makeTerminalStub({
    openSession: jest.fn().mockResolvedValue({
      sessionId: 'sess-1',
      profileId: 'prof-1',
      banner: 'Welcome!',
    }),
    takeChannel: jest.fn().mockReturnValue(channel),
    closeSession: jest.fn().mockResolvedValue(undefined),
  })
  return { channel, stub }
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------
describe('TerminalGateway.bridge', () => {
  // 1. No token
  it('closes 4401 when token is missing', async () => {
    const auth = makeAuthStub(() => HUMAN)
    const terminal = makeTerminalStub()
    const gw = buildGateway(auth, terminal)
    const socket = new FakeSocket()

    await gw.bridge(socket as unknown as WebSocket, null, 'prof-1')

    expect(socket.closedWith).toBe(4401)
    expect(terminal.openSession).not.toHaveBeenCalled()
  })

  // Also: missing profileId
  it('closes 4401 when profileId is missing', async () => {
    const auth = makeAuthStub(() => HUMAN)
    const terminal = makeTerminalStub()
    const gw = buildGateway(auth, terminal)
    const socket = new FakeSocket()

    await gw.bridge(socket as unknown as WebSocket, 'tok', null)

    expect(socket.closedWith).toBe(4401)
    expect(terminal.openSession).not.toHaveBeenCalled()
  })

  // 2. Invalid token (authenticate throws)
  it('closes 4401 when token is invalid', async () => {
    const auth: Pick<AuthService, 'redeemStreamTicket'> = {
      redeemStreamTicket: () => {
        throw new Error('Authentication required')
      },
    }
    const terminal = makeTerminalStub()
    const gw = buildGateway(auth, terminal)
    const socket = new FakeSocket()

    await gw.bridge(socket as unknown as WebSocket, 'bad-token', 'prof-1')

    expect(socket.closedWith).toBe(4401)
    expect(terminal.openSession).not.toHaveBeenCalled()
  })

  // 3. Agent identity
  it('closes 4403 for agent identity and does not call openSession', async () => {
    const auth = makeAuthStub(() => AGENT)
    const terminal = makeTerminalStub()
    const gw = buildGateway(auth, terminal)
    const socket = new FakeSocket()

    await gw.bridge(socket as unknown as WebSocket, 'agent-token', 'prof-1')

    expect(socket.closedWith).toBe(4403)
    expect(terminal.openSession).not.toHaveBeenCalled()
  })

  // 4. Happy path
  it('happy path: banner sent, channel wired for data/input/resize', async () => {
    const auth = makeAuthStub(() => HUMAN)
    const channel = new FakeChannel()
    const { stub: terminal } = defaultTerminal(channel)
    const gw = buildGateway(auth, terminal)
    const socket = new FakeSocket()

    await gw.bridge(socket as unknown as WebSocket, 'valid-tok', 'prof-1')

    // openSession called with correct identity and profileId
    expect(terminal.openSession).toHaveBeenCalledWith(HUMAN, 'prof-1')

    // banner sent as JSON
    const bannerFrame = socket.sent.find(
      (f) => typeof f === 'string' && (f as string).includes('banner'),
    )
    expect(bannerFrame).toBeDefined()
    const parsed = JSON.parse(bannerFrame as string)
    expect(parsed).toEqual({ type: 'banner', data: 'Welcome!' })

    // onData → client.send with the raw buffer
    const chunk = Buffer.from('hello pty')
    channel.pushData(chunk)
    expect(socket.sent).toContain(chunk)

    // input message → channel.write
    socket.emitMessage(JSON.stringify({ type: 'input', data: 'ls\n' }))
    expect(channel.written).toContain('ls\n')

    // resize message → channel.resize
    socket.emitMessage(JSON.stringify({ type: 'resize', cols: 100, rows: 30 }))
    expect(channel.resized).toContainEqual({ cols: 100, rows: 30 })
  })

  // 5. openSession rejects
  it('sends error frame and closes 1011 when openSession rejects', async () => {
    const auth = makeAuthStub(() => HUMAN)
    const terminal = makeTerminalStub({
      openSession: jest
        .fn()
        .mockRejectedValue(new Error('Host key mismatch — refusing to connect')),
    })
    const gw = buildGateway(auth, terminal)
    const socket = new FakeSocket()

    await gw.bridge(socket as unknown as WebSocket, 'valid-tok', 'prof-1')

    const errorFrame = socket.sent.find(
      (f) => typeof f === 'string' && (f as string).includes('error'),
    )
    expect(errorFrame).toBeDefined()
    const parsed = JSON.parse(errorFrame as string)
    expect(parsed.type).toBe('error')
    expect(parsed.message).toMatch(/Host key mismatch/)
    expect(socket.closedWith).toBe(1011)
  })

  // 5b. takeChannel returns undefined after openSession succeeds
  it('closes 1011 and calls closeSession when takeChannel returns undefined', async () => {
    const auth = makeAuthStub(() => HUMAN)
    const terminal = makeTerminalStub({
      openSession: jest.fn().mockResolvedValue({
        sessionId: 'sess-1',
        profileId: 'prof-1',
        banner: 'Welcome!',
      }),
      takeChannel: jest.fn().mockReturnValue(undefined),
      closeSession: jest.fn().mockResolvedValue(undefined),
    })
    const gw = buildGateway(auth, terminal)
    const socket = new FakeSocket()

    await gw.bridge(socket as unknown as WebSocket, 'valid-tok', 'prof-1')

    expect(socket.closedWith).toBe(1011)
    expect(terminal.closeSession).toHaveBeenCalledTimes(1)
    expect(terminal.closeSession).toHaveBeenCalledWith(HUMAN, 'sess-1')
  })

  // 6. Client close calls closeSession exactly once (closed-guard prevents double-call)
  it('calls closeSession exactly once even when both client close and channel.onClose fire', async () => {
    const auth = makeAuthStub(() => HUMAN)
    const channel = new FakeChannel()
    const { stub: terminal } = defaultTerminal(channel)
    const gw = buildGateway(auth, terminal)
    const socket = new FakeSocket()

    await gw.bridge(socket as unknown as WebSocket, 'valid-tok', 'prof-1')

    // Both paths fire — the closed-guard should deduplicate
    socket.emitClose()
    channel.triggerClose()

    expect(terminal.closeSession).toHaveBeenCalledTimes(1)
    expect(terminal.closeSession).toHaveBeenCalledWith(HUMAN, 'sess-1')
  })

  // Additional: unparseable message is ignored (no crash)
  it('ignores unparseable message frames', async () => {
    const auth = makeAuthStub(() => HUMAN)
    const channel = new FakeChannel()
    const { stub: terminal } = defaultTerminal(channel)
    const gw = buildGateway(auth, terminal)
    const socket = new FakeSocket()

    await gw.bridge(socket as unknown as WebSocket, 'valid-tok', 'prof-1')

    expect(() => socket.emitMessage('not valid json {{{')).not.toThrow()
    expect(channel.written).toHaveLength(0)
  })

  // Frames that are valid JSON but not JSON *objects*. `null` in particular used to reach
  // `msg.type` and throw a TypeError out of a synchronous ws listener — an uncaught exception
  // that takes the whole process down, and with it every other terminal session.
  describe.each([
    ['null', 'null'],
    ['an array', '[1,2,3]'],
    ['a bare number', '42'],
    ['a bare string', '"input"'],
    ['a bare boolean', 'true'],
    ['an object with a non-string data', JSON.stringify({ type: 'input', data: 42 })],
    [
      'an object with non-numeric dimensions',
      JSON.stringify({ type: 'resize', cols: '80', rows: 24 }),
    ],
    // NaN is not valid JSON, but `typeof` would have passed it: a JS client can still send 1e999.
    ['an infinite width', '{"type":"resize","cols":1e999,"rows":24}'],
    ['a negative width', JSON.stringify({ type: 'resize', cols: -1, rows: 24 })],
    ['a zero height', JSON.stringify({ type: 'resize', cols: 80, rows: 0 })],
    ['a fractional width', JSON.stringify({ type: 'resize', cols: 80.5, rows: 24 })],
    ['an absurd width', JSON.stringify({ type: 'resize', cols: 1e9, rows: 24 })],
  ])('when the client sends %s', (_label, frame) => {
    it('ignores the frame and leaves the connection usable', async () => {
      const auth = makeAuthStub(() => HUMAN)
      const channel = new FakeChannel()
      const { stub: terminal } = defaultTerminal(channel)
      const gw = buildGateway(auth, terminal)
      const socket = new FakeSocket()

      await gw.bridge(socket as unknown as WebSocket, 'valid-tok', 'prof-1')

      expect(() => socket.emitMessage(frame)).not.toThrow()
      expect(channel.written).toHaveLength(0)
      expect(channel.resized).toHaveLength(0)

      // The handler must have survived, not merely failed to crash the assertion above.
      socket.emitMessage(JSON.stringify({ type: 'input', data: 'whoami\n' }))
      expect(channel.written).toEqual(['whoami\n'])
      socket.emitMessage(JSON.stringify({ type: 'resize', cols: 80, rows: 24 }))
      expect(channel.resized).toEqual([{ cols: 80, rows: 24 }])
    })
  })
})

// REQ-0022 Story 5: a session that exceeds the idle timeout is closed, and a browser that vanished
// without a close frame (sleeping laptop, dropped network) must not keep its SSH session alive.
describe('TerminalGateway session lifecycle', () => {
  const TIMING: TerminalGatewayTiming = { idleTimeoutMs: 60_000, heartbeatIntervalMs: 10_000 }

  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  // `null` means "inject nothing", so the gateway falls back to its defaults.
  async function open(timing: TerminalGatewayTiming | null = TIMING) {
    const channel = new FakeChannel()
    const { stub: terminal } = defaultTerminal(channel)
    const gw = buildGateway(
      makeAuthStub(() => HUMAN),
      terminal,
      timing ?? undefined,
    )
    const socket = new FakeSocket()
    socket.autoPong = true
    await gw.bridge(socket as unknown as WebSocket, 'valid-tok', 'prof-1')
    return { channel, terminal, socket }
  }

  it('closes an idle session with 4408 and releases it once', async () => {
    const { terminal, socket } = await open()
    jest.advanceTimersByTime(TIMING.idleTimeoutMs + TIMING.heartbeatIntervalMs)
    expect(socket.closedWith).toBe(4408)
    expect(terminal.closeSession).toHaveBeenCalledTimes(1)
    expect(terminal.closeSession).toHaveBeenCalledWith(HUMAN, 'sess-1')
    const notice = socket.sent.find((f) => typeof f === 'string' && f.includes('inactivity'))
    expect(notice).toBeDefined()
  })

  it('does not close a session before the idle timeout', async () => {
    const { terminal, socket } = await open()
    jest.advanceTimersByTime(TIMING.idleTimeoutMs - 1)
    expect(socket.closedWith).toBeUndefined()
    expect(terminal.closeSession).not.toHaveBeenCalled()
  })

  it('counts client input as activity', async () => {
    const { socket } = await open()
    jest.advanceTimersByTime(TIMING.idleTimeoutMs - TIMING.heartbeatIntervalMs)
    socket.emitMessage(JSON.stringify({ type: 'input', data: 'x' }))
    jest.advanceTimersByTime(TIMING.idleTimeoutMs - TIMING.heartbeatIntervalMs)
    expect(socket.closedWith).toBeUndefined()
  })

  it('counts PTY output as activity', async () => {
    const { channel, socket } = await open()
    jest.advanceTimersByTime(TIMING.idleTimeoutMs - TIMING.heartbeatIntervalMs)
    channel.pushData(Buffer.from('tick'))
    jest.advanceTimersByTime(TIMING.idleTimeoutMs - TIMING.heartbeatIntervalMs)
    expect(socket.closedWith).toBeUndefined()
  })

  it('applies the default idle timeout when no timing is injected', async () => {
    const { socket } = await open(null)
    jest.advanceTimersByTime(TERMINAL_IDLE_TIMEOUT_MS - 1)
    expect(socket.closedWith).toBeUndefined()
    // The idle check runs on the heartbeat tick, so the close lands within one interval of expiry.
    jest.advanceTimersByTime(1 + DEFAULT_HEARTBEAT_INTERVAL_MS)
    expect(socket.closedWith).toBe(4408)
  })

  it('pings the client on every heartbeat interval', async () => {
    const { socket } = await open()
    jest.advanceTimersByTime(TIMING.heartbeatIntervalMs * 3)
    expect(socket.pings).toBe(3)
    expect(socket.terminated).toBe(false)
  })

  it('terminates and releases a session whose client stops answering pings', async () => {
    const { terminal, socket } = await open()
    socket.autoPong = false
    jest.advanceTimersByTime(TIMING.heartbeatIntervalMs)
    expect(socket.terminated).toBe(false)
    jest.advanceTimersByTime(TIMING.heartbeatIntervalMs)
    expect(socket.terminated).toBe(true)
    expect(terminal.closeSession).toHaveBeenCalledTimes(1)
  })

  it('stops the timers once the client closes', async () => {
    const { terminal, socket } = await open()
    socket.emitClose()
    const pingsAtClose = socket.pings
    jest.advanceTimersByTime(TIMING.idleTimeoutMs * 2)
    expect(socket.pings).toBe(pingsAtClose)
    expect(terminal.closeSession).toHaveBeenCalledTimes(1)
  })

  it('stops the timers once the SSH channel closes', async () => {
    const { channel, socket } = await open()
    channel.triggerClose()
    const pingsAtClose = socket.pings
    jest.advanceTimersByTime(TIMING.idleTimeoutMs * 2)
    expect(socket.pings).toBe(pingsAtClose)
  })
})

// The URL of this WebSocket is logged by proxies and kept in history, so it carries a one-time
// stream ticket, never the session bearer.
describe('TerminalGateway: the connection takes a stream ticket, not a session', () => {
  const url = (q: string) => ({ url: `/api/terminal/stream?${q}&profileId=prof-1` })

  function setup() {
    const auth = new AuthService()
    const session = auth.issueSession({ ...HUMAN })
    const { stub } = defaultTerminal()
    const gw = buildGateway(auth, stub)
    return { auth, session, stub, gw }
  }

  it('refuses the session bearer in the query', async () => {
    const { session, stub, gw } = setup()
    const viaToken = new FakeSocket()
    await gw.handleConnection(viaToken as unknown as WebSocket, url(`token=${session}`) as never)
    expect(viaToken.closedWith).toBe(4401)
    const viaTicketParam = new FakeSocket()
    await gw.handleConnection(
      viaTicketParam as unknown as WebSocket,
      url(`ticket=${session}`) as never,
    )
    expect(viaTicketParam.closedWith).toBe(4401)
    expect(stub.openSession).not.toHaveBeenCalled()
  })

  it('accepts a terminal ticket once, and no other kind', async () => {
    const { auth, session, stub, gw } = setup()
    const wrongKind = new FakeSocket()
    await gw.handleConnection(
      wrongKind as unknown as WebSocket,
      url(`ticket=${auth.issueStreamTicket(session, 'notifications')}`) as never,
    )
    expect(wrongKind.closedWith).toBe(4401)

    const ticket = auth.issueStreamTicket(session, 'terminal')
    const first = new FakeSocket()
    await gw.handleConnection(first as unknown as WebSocket, url(`ticket=${ticket}`) as never)
    expect(stub.openSession).toHaveBeenCalledTimes(1)
    first.close(1000)
    const replay = new FakeSocket()
    await gw.handleConnection(replay as unknown as WebSocket, url(`ticket=${ticket}`) as never)
    expect(replay.closedWith).toBe(4401)
    expect(stub.openSession).toHaveBeenCalledTimes(1)
  })
})

describe('TerminalGateway: failures stay inside the session', () => {
  async function open(terminal = defaultTerminal()) {
    const gw = buildGateway(
      makeAuthStub(() => HUMAN),
      terminal.stub,
    )
    const socket = new FakeSocket()
    await gw.bridge(socket as unknown as WebSocket, 'valid-tok', 'prof-1')
    return { ...terminal, socket }
  }

  it('closes 1011 and releases the session when the channel refuses a write', async () => {
    const { channel, stub, socket } = await open()
    channel.write = () => {
      throw new Error('write after end')
    }

    expect(() => socket.emitMessage(JSON.stringify({ type: 'input', data: 'ls\n' }))).not.toThrow()
    expect(socket.closedWith).toBe(1011)
    expect(stub.closeSession).toHaveBeenCalledTimes(1)
  })

  it('stops forwarding frames once the session is torn down', async () => {
    const { channel, socket } = await open()
    socket.emitClose()
    socket.emitMessage(JSON.stringify({ type: 'input', data: 'late\n' }))
    expect(channel.written).toHaveLength(0)
  })

  it('handles a socket error instead of leaving it uncaught, and releases the session', async () => {
    const { stub, socket } = await open()
    expect(socket.listenerCount('error')).toBe(1)
    socket.emitError(new Error('ECONNRESET'))
    socket.emitClose()
    expect(stub.closeSession).toHaveBeenCalledTimes(1)
  })

  it('closes 1011 rather than buffering output a client does not drain', async () => {
    const { channel, stub, socket } = await open()
    socket.bufferedAmount = MAX_SEND_BUFFER_BYTES + 1
    const sentBefore = socket.sent.length
    channel.pushData(Buffer.from('flood'))
    expect(socket.sent).toHaveLength(sentBefore)
    expect(socket.closedWith).toBe(1011)
    expect(stub.closeSession).toHaveBeenCalledTimes(1)
  })

  it('logs a failed release rather than leaving the rejection unhandled', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
    try {
      const terminal = defaultTerminal()
      terminal.stub.closeSession = jest.fn().mockRejectedValue(new Error('proxy gone'))
      const { socket } = await open(terminal)
      socket.emitClose()
      await new Promise((resolve) => setImmediate(resolve))
      expect(error).toHaveBeenCalledWith(expect.stringContaining('proxy gone'))
    } finally {
      error.mockRestore()
    }
  })

  it('closes 1011 when the connection handler fails unexpectedly', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
    try {
      const auth = new AuthService()
      const ticket = auth.issueStreamTicket(auth.issueSession({ ...HUMAN }), 'terminal')
      const { stub } = defaultTerminal()
      stub.takeChannel = () => {
        throw new Error('boom')
      }
      const socket = new FakeSocket()
      await expect(
        buildGateway(auth, stub).handleConnection(
          socket as unknown as WebSocket,
          {
            url: `/api/terminal/stream?ticket=${ticket}&profileId=prof-1`,
          } as never,
        ),
      ).resolves.toBeUndefined()
      expect(socket.closedWith).toBe(1011)
    } finally {
      error.mockRestore()
    }
  })
})
