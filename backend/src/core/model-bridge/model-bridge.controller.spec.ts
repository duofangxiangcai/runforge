import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ConfigService } from '@nestjs/config'
import type { Request, Response } from 'express'
import { chatText } from '../model-http/chat-stream'
import { ModelBridgeController } from './model-bridge.controller'

const TOKEN = 'bridge-secret'
// What the serving session sees: whole requests only, never one still being written.
const queued = (dir: string) =>
  readdirSync(join(dir, 'requests')).filter((f) => f.endsWith('.json'))
const BODY = {
  model: 'sonnet',
  stream: true,
  messages: [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'judge this' },
  ],
}

function fakeRes() {
  const writes: string[] = []
  const res = {
    statusCode: 0,
    headers: {} as Record<string, string>,
    status(code: number) {
      this.statusCode = code
      return this
    },
    setHeader(k: string, v: string) {
      this.headers[k] = v
    },
    flushHeaders() {},
    write(chunk: string) {
      writes.push(chunk)
      return true
    },
    end() {},
  }
  return { res: res as unknown as Response & typeof res, writes }
}

describe('ModelBridgeController', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bridge-'))
    for (const d of ['requests', 'responses']) mkdirSync(join(dir, d))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))
  const controller = (env: Record<string, string | undefined>) =>
    new ModelBridgeController({ get: (k: string) => env[k] } as unknown as ConfigService)
  const req = () => new EventEmitter() as unknown as Request

  it.each([
    ['no configured token', {}, `Bearer ${TOKEN}`],
    ['no bearer', { MODEL_BRIDGE_TOKEN: TOKEN }, undefined],
    ['a wrong bearer', { MODEL_BRIDGE_TOKEN: TOKEN }, 'Bearer nope'],
  ])('refuses a call with %s and queues nothing', async (_, env, auth) => {
    const { res } = fakeRes()
    await expect(
      controller({ ...env, MODEL_BRIDGE_DIR: dir }).complete(BODY, auth, req(), res),
    ).rejects.toThrow(/bridge token/)
    expect(readdirSync(join(dir, 'requests'))).toEqual([])
  })

  it('refuses without a queue directory, and a body it does not serve', async () => {
    const { res } = fakeRes()
    const auth = `Bearer ${TOKEN}`
    await expect(
      controller({ MODEL_BRIDGE_TOKEN: TOKEN }).complete(BODY, auth, req(), res),
    ).rejects.toThrow(/MODEL_BRIDGE_DIR/)
    await expect(
      controller({ MODEL_BRIDGE_TOKEN: TOKEN, MODEL_BRIDGE_DIR: dir }).complete(
        { ...BODY, stream: false },
        auth,
        req(),
        res,
      ),
    ).rejects.toThrow(/streamed/)
  })

  // The stream this route writes is the one `chat-stream.ts` reads for every panel lane.
  it('answers in a stream the harness chat client reads back as the answer', async () => {
    const { res, writes } = fakeRes()
    const served = (async () => {
      while (queued(dir).length === 0) await new Promise((r) => setTimeout(r, 5))
      const id = queued(dir)[0].replace(/\.json$/, '')
      writeFileSync(join(dir, 'responses', `${id}.txt`), '{"status":"green","findings":[]}')
      writeFileSync(join(dir, 'responses', `${id}.done`), '')
      return id
    })()
    await controller({ MODEL_BRIDGE_TOKEN: TOKEN, MODEL_BRIDGE_DIR: dir }).complete(
      BODY,
      `Bearer ${TOKEN}`,
      req(),
      res,
    )
    await served
    expect(res.statusCode).toBe(200)
    expect(res.headers['Content-Type']).toBe('text/event-stream')
    // A heartbeat as the client sees one, ahead of the answer: model output, not content.
    const stream = [
      'data: {"choices":[{"index":0,"delta":{"reasoning":"."}}]}\n\n',
      ...writes,
    ].join('')
    const result = await chatText(
      { providerId: 'bridge', baseUrl: 'http://bridge.test/v1', apiModel: 'sonnet', apiKey: TOKEN },
      { system: 's', userText: 'u' },
      { callClass: 'batch', fetchFn: async () => new Response(stream, { status: 200 }) },
    )
    expect(result).toMatchObject({ text: '{"status":"green","findings":[]}', finishReason: 'stop' })
  })

  it('passes the session failure to the client as a model error', async () => {
    const { res, writes } = fakeRes()
    void (async () => {
      while (queued(dir).length === 0) await new Promise((r) => setTimeout(r, 5))
      const id = queued(dir)[0].replace(/\.json$/, '')
      writeFileSync(join(dir, 'responses', `${id}.error`), 'subagent failed')
    })()
    await controller({ MODEL_BRIDGE_TOKEN: TOKEN, MODEL_BRIDGE_DIR: dir }).complete(
      BODY,
      `Bearer ${TOKEN}`,
      req(),
      res,
    )
    expect(writes.join('')).toContain('"message":"model bridge: subagent failed"')
  })

  // L-0131: the inner panel's call budget ran out a moment before the session marked its answers
  // done, and each retry queued the same prompt again under a new id, ignoring the answer on disk.
  it('gives a retry the answer its first call left behind instead of queueing it again', async () => {
    const bridge = controller({ MODEL_BRIDGE_TOKEN: TOKEN, MODEL_BRIDGE_DIR: dir })
    const auth = `Bearer ${TOKEN}`
    const caller = new EventEmitter()
    const first = bridge.complete(BODY, auth, caller as unknown as Request, fakeRes().res)
    // The caller leaves once the route listens for it: the request file is on disk a moment before
    // the route resumes and subscribes, and a `close` sent in between is lost (the call would then
    // wait out its 600 s deadline).
    while (caller.listenerCount('close') === 0) await new Promise((r) => setTimeout(r, 5))
    caller.emit('close')
    await first
    const id = queued(dir)[0].replace(/\.json$/, '')
    writeFileSync(join(dir, 'responses', `${id}.txt`), '{"status":"green","findings":[]}')
    writeFileSync(join(dir, 'responses', `${id}.done`), '')

    const { res, writes } = fakeRes()
    await bridge.complete(BODY, auth, req(), res)
    expect(queued(dir)).toEqual([`${id}.json`])
    expect(writes.join('')).toContain('{\\"status\\":\\"green\\",\\"findings\\":[]}')
  })

  it('queues a call again when its earlier request failed', async () => {
    const bridge = controller({ MODEL_BRIDGE_TOKEN: TOKEN, MODEL_BRIDGE_DIR: dir })
    const auth = `Bearer ${TOKEN}`
    const failing = (async () => {
      while (queued(dir).length === 0) await new Promise((r) => setTimeout(r, 5))
      writeFileSync(join(dir, 'responses', `${queued(dir)[0].replace(/\.json$/, '')}.error`), 'x')
    })()
    await bridge.complete(BODY, auth, req(), fakeRes().res)
    await failing
    const answering = (async () => {
      while (queued(dir).length < 2) await new Promise((r) => setTimeout(r, 5))
      const id = queued(dir)
        .map((f) => f.replace(/\.json$/, ''))
        .find((i) => !existsSync(join(dir, 'responses', `${i}.error`)))
      writeFileSync(join(dir, 'responses', `${id}.txt`), 'again')
      writeFileSync(join(dir, 'responses', `${id}.done`), '')
    })()
    const { res, writes } = fakeRes()
    await bridge.complete(BODY, auth, req(), res)
    await answering
    expect(queued(dir)).toHaveLength(2)
    expect(writes.join('')).toContain('"content":"again"')
  })
})
