// Test-only model-bridge server side: an answering loop over a `MODEL_BRIDGE_DIR`, speaking the
// file protocol of /srv/workbench/model-bridge/PROTOCOL.md (requests/<id>.json -> claimed/<id>
// -> responses/<id>.txt, then responses/<id>.done). Every request file is recorded for golden specs.
// Timers are the global ones read at call time, so fake timers drive the delay and the polling.
import * as fs from 'node:fs'
import type { AddressInfo } from 'node:net'
import * as path from 'node:path'
import { ConfigService } from '@nestjs/config'
import { Test } from '@nestjs/testing'
import { ModelBridgeController } from '../model-bridge/model-bridge.controller'

export interface BridgeRequest {
  id: string
  model: string
  system: string
  user: string
  responseFormat: unknown
  purpose: string | null
  deadline: string
}

export interface BridgeMockOptions {
  /** Requests answered at the same time; the rest wait their turn. Default 5. */
  concurrency?: number
  /** Time each answer takes. Default 0. */
  delayMs?: number
  /** Poll interval for new request files. Default 20. */
  pollMs?: number
  answer?: (req: BridgeRequest) => string
}

export interface BridgeMock {
  dir: string
  /** Every request file seen, in arrival order. */
  requests: BridgeRequest[]
  /** Peak number of requests being answered at once. */
  peak(): number
  stop(): void
}

export function startBridgeMock(dir: string, opts: BridgeMockOptions = {}): BridgeMock {
  const { concurrency = 5, delayMs = 0, pollMs = 20, answer = () => 'ok' } = opts
  for (const sub of ['requests', 'claimed', 'responses'])
    fs.mkdirSync(path.join(dir, sub), { recursive: true })
  const requests: BridgeRequest[] = []
  const queue: BridgeRequest[] = []
  const seen = new Set<string>()
  let active = 0
  let peak = 0
  let stopped = false

  const finish = (req: BridgeRequest) => {
    const base = path.join(dir, 'responses', req.id)
    try {
      fs.writeFileSync(`${base}.txt`, answer(req))
      fs.writeFileSync(`${base}.done`, '')
    } catch (e) {
      fs.writeFileSync(`${base}.error`, String(e))
    }
    active--
    pump()
  }
  const pump = () => {
    while (!stopped && active < concurrency && queue.length) {
      const req = queue.shift() as BridgeRequest
      active++
      peak = Math.max(peak, active)
      if (delayMs > 0) setTimeout(() => finish(req), delayMs)
      else finish(req)
    }
  }
  const scan = () => {
    for (const f of fs.readdirSync(path.join(dir, 'requests'))) {
      if (!f.endsWith('.json') || seen.has(f)) continue
      let req: BridgeRequest
      try {
        req = JSON.parse(fs.readFileSync(path.join(dir, 'requests', f), 'utf8')) as BridgeRequest
      } catch {
        continue // a half-written file; the real client renames atomically, so retry next tick
      }
      seen.add(f)
      fs.writeFileSync(path.join(dir, 'claimed', req.id), '')
      requests.push(req)
      queue.push(req)
    }
    pump()
  }
  const timer = setInterval(scan, pollMs)
  return {
    dir,
    requests,
    peak: () => peak,
    stop() {
      stopped = true
      clearInterval(timer)
    },
  }
}

/**
 * The backend's real bridge route (`ModelBridgeController`, unchanged) on its own loopback port,
 * writing its request files into `dir`: what a gateway route to provider `bridge` reaches.
 */
export async function startBridgeRoute(
  dir: string,
  token: string,
): Promise<{ url: string; close(): Promise<void> }> {
  const moduleRef = await Test.createTestingModule({
    controllers: [ModelBridgeController],
    providers: [
      {
        provide: ConfigService,
        useValue: new ConfigService({ MODEL_BRIDGE_TOKEN: token, MODEL_BRIDGE_DIR: dir }),
      },
    ],
  }).compile()
  const app = moduleRef.createNestApplication({ logger: false })
  app.setGlobalPrefix('api')
  await app.listen(0, '127.0.0.1')
  const { port } = app.getHttpServer().address() as AddressInfo
  return { url: `http://127.0.0.1:${port}/api/model-bridge/v1`, close: () => app.close() }
}
