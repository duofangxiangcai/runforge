import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BackendPort } from './backend-client'
import { RUNNER_CONFIG } from './contract'

// The upload spool (RNR §5, D-10): an ordered directory of `{seq}-{class}--{name}.part` files renamed
// on completion. The uploader sends in `seq` order; result.json is enqueued by the caller only after
// every earlier item was acknowledged, so it is always the last thing the backend sees (K-092).

export interface SpoolItem {
  seq: number
  cls: string
  name: string
  file: string
}
export interface Acked {
  cls: string
  name: string
  id: string
  sha256: string
}
export type DrainResult = { kind: 'drained' } | { kind: 'exhausted'; evidence: string }

export interface Timing {
  now(): number
  sleep(ms: number): Promise<void>
}
export const realTiming: Timing = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
}

const FILE = /^(\d{8})-([a-z-]+?)--(.+)$/

export class Spool {
  private seq = 0
  readonly acked = new Map<string, Acked>() // key `${cls}/${name}`
  readonly refused: { cls: string; name: string; status: number }[] = []
  retries = 0

  constructor(
    private readonly dir: string,
    private readonly backend: BackendPort,
    private readonly unit: string,
    private readonly timing: Timing = realTiming,
  ) {
    mkdirSync(dir, { recursive: true })
    for (const it of this.items()) this.seq = Math.max(this.seq, it.seq)
  }

  enqueue(cls: string, name: string, data: Buffer | string): SpoolItem {
    const seq = ++this.seq
    const base = `${String(seq).padStart(8, '0')}-${cls}--${encodeURIComponent(name)}`
    writeFileSync(join(this.dir, `${base}.part`), data)
    renameSync(join(this.dir, `${base}.part`), join(this.dir, base))
    return { seq, cls, name, file: join(this.dir, base) }
  }

  items(): SpoolItem[] {
    return readdirSync(this.dir)
      .map((f) => FILE.exec(f))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => ({
        seq: Number(m[1]),
        cls: m[2],
        name: decodeURIComponent(m[3]),
        file: join(this.dir, m[0]),
      }))
      .sort((a, b) => a.seq - b.seq)
  }

  get depth(): number {
    return this.items().length
  }

  ref(cls: string, name: string): Acked | undefined {
    return this.acked.get(`${cls}/${name}`)
  }

  /**
   * Sends every spooled item in order. 2xx: acknowledged and deleted. 4xx: refused, never retried (the
   * item is dropped and reported). 5xx / network: backoff min(30, 5·2^k) s with jitter, honouring
   * Retry-After, at most 10 tries and 240 s per drain, then `exhausted` (K-057).
   */
  async drain(): Promise<DrainResult> {
    const cfg = RUNNER_CONFIG.upload
    const started = this.timing.now()
    let tries = 0
    for (;;) {
      const next = this.items()[0]
      if (!next) return { kind: 'drained' }
      const data = readFileSync(next.file)
      const r = await this.backend.put(next.cls, next.name, data, this.unit)
      if (r.status >= 200 && r.status < 300 && r.body?.id) {
        this.acked.set(`${next.cls}/${next.name}`, {
          cls: next.cls,
          name: next.name,
          id: r.body.id,
          sha256: r.body.hash,
        })
        rmSync(next.file)
        tries = 0
        continue
      }
      if (r.status >= 400 && r.status < 500) {
        this.refused.push({ cls: next.cls, name: next.name, status: r.status })
        rmSync(next.file)
        continue
      }
      tries++
      this.retries++
      const elapsed = (this.timing.now() - started) / 1000
      if (tries >= cfg.maxTries || elapsed >= cfg.maxElapsedSec) {
        return {
          kind: 'exhausted',
          evidence: `${next.cls}/${next.name}: ${r.status || 'network'} after ${tries} tries, ${Math.round(elapsed)} s`,
        }
      }
      const backoff = Math.min(cfg.maxBackoffSec, cfg.minBackoffSec * 2 ** (tries - 1))
      const wait = Math.max(r.retryAfterSec ?? 0, backoff * (0.5 + Math.random() / 2))
      await this.timing.sleep(Math.min(wait, cfg.maxBackoffSec) * 1000)
    }
  }
}
