import { ownsWorkerRoutes } from '../core/app-role'
import { IncomingMessage } from 'node:http'
import { Injectable, Logger, Optional } from '@nestjs/common'
import { OnGatewayConnection, WebSocketGateway } from '@nestjs/websockets'
import type { RawData, WebSocket } from 'ws'
import { AuthService } from '../core/governance/auth.service'
import { errorMessage } from '../core/util/error-message'
import type { Identity } from '../core/governance/identity'
import { TERMINAL_IDLE_TIMEOUT_MS, isIdleExpired } from './session-limits'
import { TerminalService } from './terminal.service'

// WebSocket gateway that bridges a browser xterm terminal to the real ssh2 PTY, with auth +
// governance + audit delegated entirely to TerminalService and AuthService.
//
// Protocol (client → server): JSON text frames only.
//   {"type":"input","data":"<keystrokes>"}        → channel.write(data)
//   {"type":"resize","cols":<n>,"rows":<n>}       → channel.resize(cols, rows)
//   Unparseable / unknown type / bad resize size  → ignored
//
// Protocol (server → client): raw PTY bytes as binary frames. On open, one JSON text frame first:
//   {"type":"banner","data":"<banner>"}
//
// Close codes:
//   4401: missing/invalid/spent stream ticket, or no profileId
//   4403: agent identity (human-channel only)
//   4408: idle timeout: no I/O in either direction for `idleTimeoutMs` (preceded by an error frame)
//   1011: openSession failure (host-key refused, session limit, etc.), a channel that refuses a
//         write or resize, or a client that does not drain its output (see MAX_SEND_BUFFER_BYTES)
//
// Liveness: the server pings every `heartbeatIntervalMs`; a client that has not answered the previous
// ping by the next tick is terminated. Either way the session is closed through TerminalService, so
// the PTY is disposed, the session-limit slot freed and `ssh.close` audited.

// A validated client → server control frame. `JSON.parse` also accepts null, arrays and
// primitives, so the parse succeeding says nothing about the shape — and reading `.type` off a
// `null` throws out of a synchronous `ws` listener, which is an uncaught exception that kills the
// process and every other session on it. Returning a narrow union rather than casting the parse
// result keeps a later edit from reaching through to one of those shapes again.
//
// Deliberately duplicated from the harness debug terminal's gateway rather than shared: that
// module carries its own governance and audit, and coupling the two is a wider blast radius than
// this bug is worth.
type ControlFrame = { type: 'input'; data: string } | { type: 'resize'; cols: number; rows: number }

// `SshChannel.resize` forwards its arguments unchecked as SSH uint32 fields, so only integer cell
// counts in 1..MAX_TERMINAL_DIMENSION reach it. `typeof NaN === 'number'`, so the type check alone
// let NaN, negatives and fractions through. The bound is far above any real screen.
const MAX_TERMINAL_DIMENSION = 1000

function isTerminalDimension(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= MAX_TERMINAL_DIMENSION
  )
}

// Same text String(raw) produced for every shape ws can deliver, without stringifying an object:
// Buffer (default binaryType) and Buffer[] decode as UTF-8; a string passes through; an ArrayBuffer
// used to become '[object ArrayBuffer]', which never parsed as JSON, and now becomes '' (same null).
function rawFrameText(raw: RawData | string): string {
  if (typeof raw === 'string') return raw
  if (Buffer.isBuffer(raw)) return raw.toString()
  if (Array.isArray(raw)) return raw.map((b) => b.toString()).join(',')
  return ''
}

function parseControlFrame(raw: RawData): ControlFrame | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawFrameText(raw))
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null

  const msg = parsed as { type?: unknown; data?: unknown; cols?: unknown; rows?: unknown }
  if (msg.type === 'input' && typeof msg.data === 'string') {
    return { type: 'input', data: msg.data }
  }
  if (msg.type === 'resize' && isTerminalDimension(msg.cols) && isTerminalDimension(msg.rows)) {
    return { type: 'resize', cols: msg.cols, rows: msg.rows }
  }
  return null
}

export interface TerminalGatewayTiming {
  idleTimeoutMs: number
  heartbeatIntervalMs: number
}

// A dead peer is detected within two heartbeat intervals; the idle check runs on the same tick, so an
// idle session closes at most one interval after its timeout.
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 30 * 1000

const IDLE_CLOSE_CODE = 4408

// PTY output the client has not drained yet. A chatty shell (`yes`, `tail -f` on a big log) behind a
// slow client would otherwise grow `bufferedAmount` without bound in this process; past this mark
// the session is closed 1011 instead.
export const MAX_SEND_BUFFER_BYTES = 8 * 1024 * 1024

@Injectable()
@WebSocketGateway({ path: '/api/terminal/stream' })
export class TerminalGateway implements OnGatewayConnection {
  private readonly timing: TerminalGatewayTiming
  private readonly logger = new Logger(TerminalGateway.name)

  // `timing` is NOT a Nest-injected dependency: `@Optional()` lets the injector leave it undefined
  // (the defaults apply); tests pass short intervals explicitly.
  constructor(
    private readonly auth: AuthService,
    private readonly terminal: TerminalService,
    @Optional() timing?: TerminalGatewayTiming,
  ) {
    this.timing = timing ?? {
      idleTimeoutMs: TERMINAL_IDLE_TIMEOUT_MS,
      heartbeatIntervalMs: DEFAULT_HEARTBEAT_INTERVAL_MS,
    }
  }

  async handleConnection(client: WebSocket, request: IncomingMessage): Promise<void> {
    // Terminal streams are bound to the worker process (APP_ROLE, core/app-role.ts).
    if (!ownsWorkerRoutes()) return void client.close(1013, 'wrong_role')
    // Nothing awaits this promise, so a throw here would be an unhandled rejection that leaves the
    // socket open: close it instead.
    try {
      const url = new URL(request.url ?? '', 'http://localhost')
      // A one-time stream ticket (POST /api/auth/stream-ticket), never the session bearer: this URL
      // is logged by proxies and kept in history. A `token` parameter is not read at all.
      await this.bridge(client, url.searchParams.get('ticket'), url.searchParams.get('profileId'))
    } catch (err) {
      this.logger.error(`terminal stream failed: ${errorMessage(err)}`)
      if (client.readyState === client.OPEN) client.close(1011)
    }
  }

  // The session is released from fire-and-forget paths (socket close, idle, channel end), so a
  // rejection is logged here rather than left unhandled.
  private release(identity: Identity, sessionId: string): void {
    this.terminal.closeSession(identity, sessionId).catch((err: unknown) => {
      this.logger.error(`closing terminal session ${sessionId} failed: ${errorMessage(err)}`)
    })
  }

  // Extracted for unit testing with a fake socket. Returns nothing; drives the socket lifecycle.
  private safeSend(client: WebSocket, payload: string | Buffer): void {
    if (client.readyState === client.OPEN) client.send(payload)
  }

  async bridge(client: WebSocket, ticket: string | null, profileId: string | null): Promise<void> {
    if (!ticket || !profileId) return void client.close(4401)

    let identity: Identity
    try {
      identity = this.auth.redeemStreamTicket(ticket, 'terminal')
    } catch {
      return void client.close(4401)
    }

    if (identity.via === 'agent') return void client.close(4403)

    let sessionId: string
    let banner: string
    try {
      const opened = await this.terminal.openSession(identity, profileId)
      sessionId = opened.sessionId
      banner = opened.banner
    } catch (e) {
      this.safeSend(
        client,
        JSON.stringify({ type: 'error', message: e instanceof Error ? e.message : 'failed' }),
      )
      return void client.close(1011)
    }

    const channel = this.terminal.takeChannel(identity, sessionId)
    if (!channel) {
      this.release(identity, sessionId)
      return void client.close(1011)
    }

    this.safeSend(client, JSON.stringify({ type: 'banner', data: banner }))

    let closed = false
    let lastActivityAt = Date.now()
    let alive = true
    const teardown = (): void => {
      if (closed) return
      closed = true
      clearInterval(ticker)
      this.release(identity, sessionId)
    }

    const ticker = setInterval(() => {
      if (isIdleExpired(lastActivityAt, Date.now(), this.timing.idleTimeoutMs)) {
        const minutes = Math.round(this.timing.idleTimeoutMs / 60_000)
        this.safeSend(
          client,
          JSON.stringify({
            type: 'error',
            message: `session closed after ${minutes} minutes of inactivity`,
          }),
        )
        if (client.readyState === client.OPEN) client.close(IDLE_CLOSE_CODE)
        return teardown()
      }
      if (!alive) {
        client.terminate()
        return teardown()
      }
      alive = false
      client.ping()
    }, this.timing.heartbeatIntervalMs)
    // A pending heartbeat must not keep the process alive on shutdown.
    ticker.unref?.()

    client.on('pong', () => {
      alive = true
    })

    // SshChannel has no way to unsubscribe, so every listener below checks `closed` itself.
    channel.onData((chunk) => {
      if (closed) return
      lastActivityAt = Date.now()
      if (client.bufferedAmount > MAX_SEND_BUFFER_BYTES) {
        if (client.readyState === client.OPEN) client.close(1011)
        return teardown()
      }
      this.safeSend(client, chunk)
    })

    channel.onClose(() => {
      if (client.readyState === client.OPEN) client.close()
      teardown()
    })

    client.on('message', (raw: RawData) => {
      if (closed) return
      const frame = parseControlFrame(raw)
      if (!frame) return
      lastActivityAt = Date.now()
      // A throw out of a synchronous `ws` listener is an uncaught exception that kills the process,
      // and a stream that has already ended throws on write.
      try {
        if (frame.type === 'input') {
          channel.write(frame.data)
        } else {
          channel.resize(frame.cols, frame.rows)
        }
      } catch {
        if (client.readyState === client.OPEN) client.close(1011)
        teardown()
      }
    })

    client.on('close', teardown)
    // `ws` emits 'error' on a broken socket (ECONNRESET, an invalid frame); with no listener that
    // is an uncaught exception. 'close' follows it, `teardown` is idempotent.
    client.on('error', teardown)
  }
}
