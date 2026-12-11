import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { Inject, Injectable, Logger, Optional } from '@nestjs/common'
import { OnGatewayConnection, WebSocketGateway } from '@nestjs/websockets'
import type { RawData, WebSocket } from 'ws'
import { AuthService } from '../../core/governance/auth.service'
import { errorMessage } from '../../core/util/error-message'
import { HAC_TERMINAL, type DebugTerminalPort, type TerminalStream } from './hac.ports'

// D-13.5 debug terminal: `terminal.open` (admitted + recorded by HAC) opens CAP's transport and
// parks the stream here under a one-time streamId; the browser attaches over
// /api/hac/terminal/stream?ticket=<debug-terminal stream ticket>&streamId=<id>. Only the person who
// opened it can attach; an unattached stream is closed after ATTACH_TIMEOUT_MS.
//
// Protocol: client → server JSON text frames {"type":"input","data":"..."}; server → client binary
// frames (terminal output). Close codes: 4401 bad ticket / unknown stream, 4403 not the opener.

const ATTACH_TIMEOUT_MS = 60_000
const MAX_SEND_BUFFER_BYTES = 8 * 1024 * 1024

interface Parked {
  stream: TerminalStream
  writer: WritableStreamDefaultWriter<Uint8Array>
  userId: string
  runId: string
  workspaceId: string
  attached: boolean
}

@Injectable()
export class HacTerminals {
  private readonly logger = new Logger(HacTerminals.name)
  private readonly parked = new Map<string, Parked>()

  constructor(@Optional() @Inject(HAC_TERMINAL) private readonly cap?: DebugTerminalPort) {}

  get available(): boolean {
    return !!this.cap
  }

  async open(
    workspaceId: string,
    runId: string,
    userId: string,
  ): Promise<{ ok: true; streamId: string } | { ok: false; text: string }> {
    if (!this.cap)
      return { ok: false, text: 'the debug terminal (CAP) is not available in this deployment' }
    let stream: TerminalStream
    try {
      stream = await this.cap.open(workspaceId, { kind: 'workspace' }, { accountId: userId })
    } catch (err) {
      return { ok: false, text: errorMessage(err) }
    }
    const streamId = randomUUID()
    this.parked.set(streamId, {
      stream,
      writer: stream.stdin.getWriter(),
      userId,
      runId,
      workspaceId,
      attached: false,
    })
    void stream.closed.then(() => this.parked.delete(streamId))
    setTimeout(() => {
      const p = this.parked.get(streamId)
      if (p && !p.attached) void this.end(streamId)
    }, ATTACH_TIMEOUT_MS).unref()
    return { ok: true, streamId }
  }

  // terminal.close: every stream of the Run's Workspaces (or one Workspace) this process holds.
  async closeFor(runId: string, workspaceId?: string): Promise<number> {
    const ids = [...this.parked].filter(
      ([, p]) => p.runId === runId && (!workspaceId || p.workspaceId === workspaceId),
    )
    await Promise.all(ids.map(([id]) => this.end(id)))
    if (workspaceId && this.cap) await this.cap.closeAllFor(workspaceId)
    return ids.length
  }

  take(streamId: string, userId: string): Parked | 'unknown' | 'forbidden' {
    const p = this.parked.get(streamId)
    if (!p || p.attached) return 'unknown'
    if (p.userId !== userId) return 'forbidden'
    p.attached = true
    return p
  }

  async end(streamId: string): Promise<void> {
    const p = this.parked.get(streamId)
    this.parked.delete(streamId)
    if (!p) return
    await p.writer
      .close()
      .catch((e: unknown) => this.logger.debug(`close ${streamId}: ${errorMessage(e)}`))
  }
}

@Injectable()
@WebSocketGateway({ path: '/api/hac/terminal/stream' })
export class HacTerminalGateway implements OnGatewayConnection {
  private readonly logger = new Logger(HacTerminalGateway.name)

  constructor(
    private readonly auth: AuthService,
    private readonly terminals: HacTerminals,
  ) {}

  async handleConnection(client: WebSocket, request: IncomingMessage): Promise<void> {
    try {
      const url = new URL(request.url ?? '', 'http://localhost')
      let userId: string
      try {
        const identity = this.auth.redeemStreamTicket(
          url.searchParams.get('ticket'),
          'debug-terminal',
        )
        if (identity.via === 'agent') return void client.close(4403)
        userId = identity.username
      } catch {
        return void client.close(4401)
      }
      const streamId = url.searchParams.get('streamId') ?? ''
      const p = this.terminals.take(streamId, userId)
      if (p === 'unknown') return void client.close(4401)
      if (p === 'forbidden') return void client.close(4403)
      this.bridge(client, streamId, p)
    } catch (err) {
      this.logger.error(`debug terminal stream failed: ${errorMessage(err)}`)
      if (client.readyState === client.OPEN) client.close(1011)
    }
  }

  private bridge(client: WebSocket, streamId: string, p: Parked): void {
    const { stream, writer } = p
    const reader = stream.stdout.getReader()
    let done = false
    const teardown = (): void => {
      if (done) return
      done = true
      void reader.cancel().catch(() => undefined)
      void this.terminals.end(streamId)
      if (client.readyState === client.OPEN) client.close(1000)
    }
    void (async () => {
      for (;;) {
        const { value, done: eof } = await reader
          .read()
          .catch(() => ({ value: undefined, done: true }))
        if (eof || done) break
        if (client.bufferedAmount > MAX_SEND_BUFFER_BYTES) {
          client.close(1011)
          break
        }
        if (value && client.readyState === client.OPEN) client.send(Buffer.from(value))
      }
      teardown()
    })()
    void stream.closed.then(teardown)
    client.on('message', (raw: RawData) => {
      let frame: unknown
      try {
        frame = JSON.parse(raw.toString())
      } catch {
        return
      }
      const f = frame as { type?: unknown; data?: unknown } | null
      if (f && f.type === 'input' && typeof f.data === 'string')
        void writer.write(new TextEncoder().encode(f.data)).catch(teardown)
    })
    client.on('close', teardown)
    client.on('error', teardown)
  }
}
