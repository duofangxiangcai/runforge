import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type {
  Heartbeat,
  MountPlan,
  ResultCall,
  VerdictKeyAnswer,
  VerdictKeyRequest,
} from './contract'
import { sha256Hex } from '../../core/util/sha256'

// The runner's only peer: three :3002 endpoint families (VEX §2.3, STO §2), each call carrying the
// Attempt's runner token. A reply is a status plus an optional body; the runner decides what a status means.

export interface Reply<T = unknown> {
  status: number // 0 = network error / timeout
  body?: T
  retryAfterSec?: number
}

export interface BackendPort {
  started(body: { podName: string; startedAt: string }): Promise<Reply>
  heartbeat(hb: Heartbeat): Promise<Reply>
  ping(): Promise<Reply>
  mount(): Promise<Reply<MountPlan>>
  verdictKeys(req: VerdictKeyRequest, timeoutMs: number): Promise<Reply<VerdictKeyAnswer>>
  put(
    cls: string,
    name: string,
    data: Buffer,
    unit: string,
  ): Promise<Reply<{ id: string; hash: string }>>
  result(call: ResultCall): Promise<Reply>
}

export class HttpBackend implements BackendPort {
  constructor(
    private readonly baseUrl: string,
    private readonly attemptId: string,
    private readonly token: string,
    private readonly timeoutMs = 30_000,
  ) {}

  started(body: { podName: string; startedAt: string }) {
    return this.call('POST', 'started', body)
  }
  heartbeat(hb: Heartbeat) {
    return this.call('POST', 'heartbeat', hb)
  }
  ping() {
    return this.call('GET', 'ping')
  }
  mount() {
    return this.call<MountPlan>('GET', 'mount')
  }
  verdictKeys(req: VerdictKeyRequest, timeoutMs: number) {
    return this.call<VerdictKeyAnswer>('POST', 'verdict-keys', req, timeoutMs)
  }
  result(call: ResultCall) {
    return this.call('POST', 'result', call)
  }
  put(cls: string, name: string, data: Buffer, unit: string) {
    return this.request<{ id: string; hash: string }>(
      'PUT',
      `artifacts/${encodeURIComponent(cls)}/${encodeURIComponent(name)}`,
      data,
      {
        'content-type': 'application/octet-stream',
        'content-sha256': sha256Hex(data),
        'x-harness-unit': unit,
      },
      this.timeoutMs * 4,
    )
  }

  private call<T>(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = this.timeoutMs,
  ): Promise<Reply<T>> {
    return this.request<T>(
      method,
      path,
      body === undefined ? undefined : JSON.stringify(body),
      body === undefined ? {} : { 'content-type': 'application/json' },
      timeoutMs,
    )
  }

  private async request<T>(
    method: string,
    path: string,
    body: string | Buffer | undefined,
    headers: Record<string, string>,
    timeoutMs: number,
  ): Promise<Reply<T>> {
    const url = `${this.baseUrl.replace(/\/$/, '')}/v1/attempts/${encodeURIComponent(this.attemptId)}/${path}`
    try {
      const res = await fetch(url, {
        method,
        headers: { ...headers, authorization: `Bearer ${this.token}` },
        body: typeof body === 'string' || body === undefined ? body : new Uint8Array(body),
        signal: AbortSignal.timeout(timeoutMs),
      })
      const text = await res.text()
      let parsed: unknown
      try {
        parsed = text ? JSON.parse(text) : undefined
      } catch {
        parsed = undefined
      }
      const ra = Number(res.headers.get('retry-after'))
      return { status: res.status, body: parsed as T, ...(ra > 0 ? { retryAfterSec: ra } : {}) }
    } catch {
      return { status: 0 }
    }
  }
}

/**
 * Sandbox backend (RNR L3.3, Q-020): an in-process fake of the three endpoint families that writes
 * everything under `outDir`. `down` simulates a backend gap (every call answers 0).
 */
export class FakeBackend implements BackendPort {
  down = false
  readonly calls: { kind: string; at: number; detail?: unknown }[] = []
  verdictAnswer: VerdictKeyAnswer | null = null
  mountPlan: MountPlan = { worktree: [] }
  manualState?: string // manual mode: what ping answers (VEX's manual_state)

  constructor(private readonly outDir: string) {
    mkdirSync(join(outDir, 'artifacts'), { recursive: true })
  }

  private log<T>(kind: string, detail?: unknown, reply: Reply<T> = { status: 204 }): Reply<T> {
    if (this.down) return { status: 0 }
    this.calls.push({ kind, at: Date.now(), detail })
    writeFileSync(join(this.outDir, 'calls.jsonl'), JSON.stringify({ kind, detail }) + '\n', {
      flag: 'a',
    })
    return reply
  }

  async started(body: { podName: string; startedAt: string }) {
    return this.log('started', body)
  }
  async heartbeat(hb: Heartbeat) {
    return this.log('heartbeat', hb)
  }
  async ping() {
    return this.manualState
      ? this.log('ping', undefined, { status: 200, body: { manual: this.manualState } })
      : this.log('ping')
  }
  async mount() {
    return this.log<MountPlan>('mount', undefined, { status: 200, body: this.mountPlan })
  }
  async verdictKeys(req: VerdictKeyRequest) {
    if (!this.verdictAnswer) return this.down ? { status: 0 } : { status: 404 }
    return this.log<VerdictKeyAnswer>('verdict-keys', req, {
      status: 200,
      body: this.verdictAnswer,
    })
  }
  async put(cls: string, name: string, data: Buffer) {
    if (this.down) return { status: 0 }
    const id = randomUUID()
    writeFileSync(join(this.outDir, 'artifacts', `${cls}--${name}`), data)
    return this.log<{ id: string; hash: string }>(
      'put',
      { cls, name, bytes: data.length, id },
      {
        status: 201,
        body: { id, hash: sha256Hex(data) },
      },
    )
  }
  async result(call: ResultCall) {
    return this.log('result', call, { status: 202 })
  }
}
