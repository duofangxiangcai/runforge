import { describe, it, expect, beforeEach } from 'vitest'
import { openWsSession } from './wsSession'
import { HostKeyMismatchError, SessionLimitError } from './contract'

class FakeWS {
  static OPEN = 1
  static instances: FakeWS[] = []
  readyState = 1
  binaryType = ''
  sent: string[] = []
  onmessage: ((ev: { data: unknown }) => void) | null = null
  onclose: ((ev: { code: number }) => void) | null = null
  onerror: (() => void) | null = null
  constructor(public url: string) {
    FakeWS.instances.push(this)
  }
  send(d: string) {
    this.sent.push(d)
  }
  close() {
    this.onclose?.({ code: 1000 })
  }
  msg(data: unknown) {
    this.onmessage?.({ data })
  }
}

beforeEach(() => {
  FakeWS.instances = []
  ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWS as unknown
})

describe('openWsSession', () => {
  it('resolves on banner, streams output, sends input + resize', async () => {
    const p = openWsSession('ws://x/stream?token=t&profileId=p')
    const ws = FakeWS.instances[0]
    ws.msg(JSON.stringify({ type: 'banner', data: 'hi' }))
    const session = await p
    expect(session.kind).toBe('stream')
    const out: string[] = []
    session.onData((c) => out.push(c))
    expect(out.join('')).toContain('hi')
    ws.msg(new TextEncoder().encode('row1').buffer)
    expect(out.join('')).toContain('row1')
    session.send('ls\n')
    expect(ws.sent.some((s) => s.includes('"type":"input"') && s.includes('ls'))).toBe(true)
    session.resize(120, 40)
    expect(ws.sent.some((s) => s.includes('"type":"resize"') && s.includes('120'))).toBe(true)
  })

  it('decodes a multi-byte character split across two binary frames', async () => {
    const { ws, session } = await openWithBanner()
    const out: string[] = []
    session.onData((c) => out.push(c))
    const bytes = new TextEncoder().encode('\u00e9')
    ws.msg(bytes.slice(0, 1).buffer)
    ws.msg(bytes.slice(1).buffer)
    expect(out.join('')).toContain('\u00e9')
    expect(out.join('')).not.toContain('\uFFFD')
  })

  it('does not resolve before the banner: an early data frame is buffered, a later error rejects', async () => {
    const p = openWsSession('ws://x/stream')
    const ws = FakeWS.instances[0]
    ws.msg(new TextEncoder().encode('early').buffer)
    ws.msg(JSON.stringify({ type: 'error', message: 'Host key mismatch — refusing to connect' }))
    await expect(p).rejects.toBeInstanceOf(HostKeyMismatchError)
  })

  it('keeps output that arrived before the banner for the first listener', async () => {
    const p = openWsSession('ws://x/stream')
    const ws = FakeWS.instances[0]
    ws.msg(new TextEncoder().encode('early').buffer)
    ws.msg(JSON.stringify({ type: 'banner', data: 'hi' }))
    const session = await p
    const out: string[] = []
    session.onData((c) => out.push(c))
    expect(out.join('')).toContain('early')
  })

  it('rejects with HostKeyMismatchError on an error frame', async () => {
    const p = openWsSession('ws://x/stream')
    FakeWS.instances[0].msg(JSON.stringify({ type: 'error', message: 'host key mismatch' }))
    await expect(p).rejects.toBeInstanceOf(HostKeyMismatchError)
  })

  it('rejects on an early close before any frame', async () => {
    const p = openWsSession('ws://x/stream')
    FakeWS.instances[0].onclose?.({ code: 4403 })
    await expect(p).rejects.toBeTruthy()
  })

  it('rejects with SessionLimitError on an error frame', async () => {
    const p = openWsSession('ws://x/stream')
    FakeWS.instances[0].msg(JSON.stringify({ type: 'error', message: 'session limit reached' }))
    await expect(p).rejects.toBeInstanceOf(SessionLimitError)
  })

  it('onClose fires when the socket closes after the session is live', async () => {
    const p = openWsSession('ws://x/stream')
    const ws = FakeWS.instances[0]
    ws.msg(JSON.stringify({ type: 'banner', data: 'hi' }))
    const session = await p
    let closed = false
    session.onClose(() => (closed = true))
    ws.onclose?.({ code: 1000 })
    expect(closed).toBe(true)
  })

  async function openWithBanner() {
    const p = openWsSession('ws://x/stream')
    const ws = FakeWS.instances[FakeWS.instances.length - 1]
    ws.msg(JSON.stringify({ type: 'banner', data: 'hi' }))
    const session = await p
    return { ws, session }
  }

  it('a viewers control frame is not printed onto the terminal screen', async () => {
    const { ws, session } = await openWithBanner()
    const chunks: string[] = []
    session.onData((c) => chunks.push(c))

    ws.msg(JSON.stringify({ type: 'viewers', count: 3 }))

    expect(chunks.join('')).not.toContain('viewers')
    expect(session.viewers).toBe(3)
  })

  it('a viewers frame notifies registered listeners', async () => {
    const { ws, session } = await openWithBanner()
    const seen: number[] = []
    session.onViewers((n) => seen.push(n))
    ws.msg(JSON.stringify({ type: 'viewers', count: 2 }))
    expect(seen).toEqual([2])
  })
})
