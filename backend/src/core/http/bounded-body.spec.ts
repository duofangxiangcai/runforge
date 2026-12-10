import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer, request, type Server, type ServerResponse } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import { join } from 'node:path'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { boundedBodyReader, type BoundedBodyOptions, type ParsedRequest } from './bounded-body'

// The state machine both raised-limit readers are made of, tested once, here, where it lives.
//
// It exists because it was written twice. `bootstrap.ts`'s wiki event reader was a near
// line-for-line copy of `harness/artifact/artifact-body.ts`'s result reader: same chunk loop, same
// byte cap, same 413 body, same parsed-body handshake, same silent error handler, and the copy even
// cross-referenced its twin by line number twice instead of importing it. Three reviewers of WP-39.6
// found that independently. This package had already settled the same question once, when the two
// rollout plan parsers became one reader (`fix/duplicate-plan-parsers`).
//
// The extraction is a MOVE and not a redesign. Two things that look like omissions are shared and
// deliberate: no early reject on `content-length`, and no listener for a client abort. Both readers
// behaved that way before, so both behave that way after; changing either here would be a silent
// behaviour change smuggled in under a refactor.

const LIMIT = 32

// The socket under a request, reduced to the two calls a refusal makes on it: the half-close that
// follows the flushed 413, and the teardown once lingering is over.
class FakeSocket extends EventEmitter {
  ended = false
  destroyed = false

  end(): void {
    this.ended = true
  }

  destroy(): void {
    this.destroyed = true
    this.emit('close')
  }
}

// A request that is an event source and nothing else. A real socket is not needed to prove a state
// machine, and a fake one lets a test emit the sequences a real client only produces under load: a
// chunk after the refusal, an 'end' after a socket error.
class FakeRequest extends EventEmitter {
  destroyed = false
  body?: unknown
  _body?: boolean
  readonly socket = new FakeSocket()

  constructor(
    readonly method = 'POST',
    readonly url = '/api/anything',
    readonly headers: Record<string, string> = { 'content-type': 'application/json' },
  ) {
    super()
  }

  destroy(): void {
    this.destroyed = true
  }
}

// Records what was written rather than writing it, so the 413 can be asserted as a whole document
// and not only as a status code.
class FakeResponse extends EventEmitter {
  status?: number
  headers?: Record<string, string>
  payload = ''
  // Node's own field, `false` here as for a client that sent `Connection: close`. What it held when
  // the head was written is what decides whether Node closes the connection itself.
  shouldKeepAlive = false
  keepAliveAtWriteHead?: boolean

  writeHead(status: number, headers: Record<string, string>): this {
    this.status = status
    this.headers = headers
    this.keepAliveAtWriteHead = this.shouldKeepAlive
    return this
  }

  end(chunk?: string): this {
    if (chunk !== undefined) this.payload += chunk
    return this
  }
}

interface Harness {
  req: FakeRequest
  res: FakeResponse
  next: (err?: unknown) => void
  nextCalls: unknown[][]
  decoded: string[]
  run: () => void
}

function harness(over: Partial<BoundedBodyOptions> = {}, res = new FakeResponse()): Harness {
  const req = new FakeRequest()
  const nextCalls: unknown[][] = []
  const decoded: string[] = []
  const next = (...args: unknown[]): void => {
    nextCalls.push(args)
  }
  const reader = boundedBodyReader({
    label: 'testReader',
    maxBytes: LIMIT,
    message: `test payload exceeds ${LIMIT} bytes`,
    matches: () => true,
    decode: (text) => {
      decoded.push(text)
      return { decodedFrom: text }
    },
    ...over,
  })
  return {
    req,
    res,
    next,
    nextCalls,
    decoded,
    run: () => reader(req as unknown as ParsedRequest, res as unknown as ServerResponse, next),
  }
}

describe('the bounded body reader', () => {
  it('reads a matching body under the limit, decodes it once and hands the request on', () => {
    const h = harness()
    h.run()
    // Two chunks, because the cap is on the SUM: a reader that only measured single chunks would
    // pass this and let an unbounded upload through one 8 KB frame at a time.
    h.req.emit('data', Buffer.from('{"a":1,'))
    h.req.emit('data', Buffer.from('"b":2}'))
    h.req.emit('end')
    expect(h.decoded).toEqual(['{"a":1,"b":2}'])
    expect(h.req.body).toEqual({ decodedFrom: '{"a":1,"b":2}' })
    expect(h.nextCalls).toEqual([[]])
  })

  it('accepts a body of exactly the limit, so the declared number is inclusive', () => {
    const h = harness()
    h.run()
    h.req.emit('data', Buffer.alloc(LIMIT, 0x61))
    h.req.emit('end')
    expect(h.res.status).toBeUndefined()
    expect(h.nextCalls).toEqual([[]])
  })

  it('sets the parsed-body flag, so the framework parser downstream steps aside', () => {
    // Asserted on an EMPTY body on purpose: nothing was read, and the handshake still has to happen.
    // Without it the framework's own json parser waits on a stream that has already ended, and the
    // request hangs instead of reaching the controller.
    const h = harness()
    h.run()
    h.req.emit('end')
    expect({ flag: h.req._body, decoded: h.decoded }).toEqual({ flag: true, decoded: [''] })
    expect(h.nextCalls).toEqual([[]])
  })

  it('answers the 413 itself, lingers until the upload ends and hands nothing downstream', () => {
    const h = harness()
    h.run()
    h.req.emit('data', Buffer.alloc(LIMIT + 1, 0x62))
    expect(h.res.status).toBe(413)
    expect(h.res.headers).toEqual({ 'content-type': 'application/json' })
    // The whole document, not only the status: a 413 from the framework's undeclared default reads
    // the same from outside, so a status-only assertion would stay green if this reader never
    // claimed the route at all.
    expect(JSON.parse(h.res.payload)).toEqual({
      statusCode: 413,
      error: 'Payload Too Large',
      message: `test payload exceeds ${LIMIT} bytes`,
    })
    // Kept alive AS THE HEAD WAS WRITTEN, even for a client that asked for `Connection: close`:
    // otherwise Node destroys the socket itself once the 413 is flushed, with the rest of the upload
    // unread, and that reset is what loses the 413 on the client.
    expect(h.res.keepAliveAtWriteHead).toBe(true)
    // Nothing torn down before the refusal is flushed: a 413 still in the write buffer would reach
    // the client as a connection reset.
    expect({ ended: h.req.socket.ended, destroyed: h.req.socket.destroyed }).toEqual({
      ended: false,
      destroyed: false,
    })
    // Flushed: half-closed, so the client reads the 413 and then the end of the stream, but not
    // destroyed while upload data is still arriving.
    h.res.emit('finish')
    expect({ ended: h.req.socket.ended, destroyed: h.req.socket.destroyed }).toEqual({
      ended: true,
      destroyed: false,
    })
    // Answered here rather than handed on: middleware registered this early is upstream of the
    // framework's exception filters, so passing an error would reach Express's default handler and
    // turn a legible 413 into a 500 with an HTML body.
    expect(h.nextCalls).toEqual([])
    // A late chunk is discarded, and the trailing 'end' (the upload fully read, so nothing is left
    // unread to provoke a reset) is what closes the connection. Neither hands the request on. This
    // is the real sequence, not a contrived one: the client's next frames are already in flight when
    // the refusal is written.
    h.req.emit('data', Buffer.alloc(4, 0x63))
    expect(h.req.socket.destroyed).toBe(false)
    h.req.emit('end')
    expect(h.req.socket.destroyed).toBe(true)
    expect(h.nextCalls).toEqual([])
    expect(h.req.body).toBeUndefined()
    expect(h.decoded).toEqual([])
  })

  it('goes quiet on a socket error, and a trailing end after it changes nothing', () => {
    const h = harness()
    h.run()
    h.req.emit('data', Buffer.from('half a doc'))
    // A sender dropping the connection mid-POST is the routine failure mode of both callers (a dying
    // Pod, a GitLab runner losing the network). The socket is gone, so there is nothing to answer
    // and nothing to hand on; the only job is to make sure a trailing 'end' does not resume the
    // request on a dead connection.
    h.req.emit('error', new Error('ECONNRESET'))
    h.req.emit('end')
    expect(h.nextCalls).toEqual([])
    expect(h.req.body).toBeUndefined()
    expect(h.res.status).toBeUndefined()
  })

  it('hands a non-matching request straight on without reading a byte of it', () => {
    const h = harness({ matches: () => false })
    h.run()
    expect(h.nextCalls).toEqual([[]])
    // No listeners at all, which is stronger than "did not set a body": a reader that subscribed and
    // then discarded would still buffer the whole request in memory for every route in the app.
    expect(h.req.listenerCount('data')).toBe(0)
    expect(h.req.listenerCount('end')).toBe(0)
    expect(h.req.body).toBeUndefined()
  })

  it('carries the caller label as the function name, so a stack trace still names the endpoint', () => {
    // Both readers were named functions before the extraction, and the name is what identifies them
    // in an Express middleware stack. A shared factory that returned an anonymous closure would make
    // every raised-limit route look the same in a trace.
    const reader = boundedBodyReader({
      label: 'wikiEventBodyReader',
      maxBytes: LIMIT,
      message: 'nope',
      matches: () => false,
      decode: (text) => text,
    })
    expect(reader.name).toBe('wikiEventBodyReader')
  })

  it('is the one copy: neither caller keeps a state machine of its own', () => {
    // The finding this module answers was duplication, so the test for it has to be about the
    // callers and not about behaviour: two correct copies pass every behavioural test there is. This
    // fails the moment someone pastes the loop back into either file.
    const callers = {
      bootstrap: readFileSync(join(__dirname, '..', '..', 'bootstrap.ts'), 'utf8'),
      artifact: readFileSync(
        join(__dirname, '..', '..', 'harness', 'artifact', 'artifact-body.ts'),
        'utf8',
      ),
    }
    for (const [name, source] of Object.entries(callers)) {
      expect({
        file: name,
        buildsOnTheSharedReader: source.includes('boundedBodyReader('),
      }).toEqual({ file: name, buildsOnTheSharedReader: true })
      // The three fragments that made the two files a copy of each other: the chunk loop, the 413
      // answer and the parsed-body handshake. Each may exist exactly once in this repo, above.
      for (const fragment of ['req.on(', 'writeHead(', 'req._body']) {
        expect({ file: name, fragment, present: source.includes(fragment) }).toEqual({
          file: name,
          fragment,
          present: false,
        })
      }
    }
  })
})

// The `decode` contract says "neither may throw", and nothing enforced it. A decoder that did threw
// out of the 'end' LISTENER, where there is no caller to catch it: Node turns an exception raised
// inside an event handler into an uncaught exception, and the default handler ends the process. So
// one malformed body on a raised-limit route could take the whole backend down, and `next` was
// never called either way. Today's two decoders (`(text) => text` and bootstrap's catching
// `readJson`) do not throw, which is what makes this latent rather than live — and exactly why the
// next decoder somebody writes must not be able to make it live again.
describe('a decoder that throws', () => {
  const throwing = (): never => {
    throw new SyntaxError('Unexpected end of JSON input')
  }

  it('does not escape the end listener as an uncaught exception', () => {
    const h = harness({ decode: throwing })
    h.run()
    h.req.emit('data', Buffer.from('not json'))
    expect(() => h.req.emit('end')).not.toThrow()
  })

  it('is handed to next(err) so Express answers instead of the process dying', () => {
    const h = harness({ decode: throwing })
    h.run()
    h.req.emit('end')
    expect(h.nextCalls).toHaveLength(1)
    expect(h.nextCalls[0][0]).toBeInstanceOf(SyntaxError)
  })

  it('leaves the request unmarked as parsed, since nothing parsed it', () => {
    const h = harness({ decode: throwing })
    h.run()
    h.req.emit('end')
    expect(h.req._body).toBeUndefined()
    expect(h.req.body).toBeUndefined()
  })

  it('still marks a request whose decoder succeeded', () => {
    const h = harness()
    h.run()
    h.req.emit('end')
    expect(h.req._body).toBe(true)
    expect(h.nextCalls).toEqual([[]])
  })
})

// THE HOLE THIS CLOSES: the refusal used to destroy the request as soon as the 413 was flushed, and
// a client that is still uploading has data in flight at that moment. Closing a socket with unread
// data in its receive buffer sends a reset instead of a FIN, and a client stack that drops what it
// had buffered on a reset (Windows does) never shows the 413: Node's client reported ECONNRESET for
// most 9 MiB uploads against an 8 MiB limit, from Windows to a Linux server too. So the refusal now
// LINGERS: it half-closes, keeps reading and discarding what is still arriving, and only then
// destroys the socket, at the end of the upload, at a byte cap or at a timer, whichever comes first.
describe('a refused upload', () => {
  const refuse = (h: Harness): void => {
    h.run()
    h.req.emit('data', Buffer.alloc(LIMIT + 1, 0x62))
  }

  afterEach(() => {
    jest.useRealTimers()
  })

  it('waits for the flush when the upload ends before the 413 is written out', () => {
    const h = harness()
    refuse(h)
    h.req.emit('end')
    expect(h.req.socket.destroyed).toBe(false)
    h.res.emit('finish')
    expect(h.req.socket.destroyed).toBe(true)
  })

  it('stops discarding at the byte cap and closes the connection', () => {
    const h = harness({ lingerBytes: 8 })
    refuse(h)
    h.res.emit('finish')
    // Exactly the cap is still discarded: the cap is inclusive, like the limit it follows.
    h.req.emit('data', Buffer.alloc(5))
    h.req.emit('data', Buffer.alloc(3))
    expect(h.req.socket.destroyed).toBe(false)
    h.req.emit('data', Buffer.alloc(1))
    expect(h.req.socket.destroyed).toBe(true)
  })

  it('does not close on the byte cap before the 413 is flushed', () => {
    // The flush is the one thing the cap must not overtake: a reset before it is the original bug.
    const h = harness({ lingerBytes: 8 })
    refuse(h)
    h.req.emit('data', Buffer.alloc(9))
    expect(h.req.socket.destroyed).toBe(false)
    h.res.emit('finish')
    expect(h.req.socket.destroyed).toBe(true)
  })

  it('closes the connection when the timer runs out on an upload that stalls', () => {
    jest.useFakeTimers()
    const h = harness({ lingerMs: 50 })
    refuse(h)
    h.res.emit('finish')
    jest.advanceTimersByTime(49)
    expect(h.req.socket.destroyed).toBe(false)
    jest.advanceTimersByTime(1)
    expect(h.req.socket.destroyed).toBe(true)
  })

  it('starts the timer only once the 413 is flushed', () => {
    jest.useFakeTimers()
    const h = harness({ lingerMs: 50 })
    refuse(h)
    jest.advanceTimersByTime(500)
    expect(h.req.socket.destroyed).toBe(false)
    expect(jest.getTimerCount()).toBe(0)
  })

  it('clears the timer when the connection closes first', () => {
    jest.useFakeTimers()
    const h = harness({ lingerMs: 50 })
    refuse(h)
    h.res.emit('finish')
    expect(jest.getTimerCount()).toBe(1)
    h.req.emit('end')
    expect(jest.getTimerCount()).toBe(0)
  })

  it('never holds the process open with the timer', () => {
    // A linger is housekeeping for one refused client: a shutdown must not wait it out.
    const timers: NodeJS.Timeout[] = []
    const real = global.setTimeout
    const spy = jest.spyOn(global, 'setTimeout').mockImplementation(((
      fn: () => void,
      ms?: number,
    ) => {
      const timer = real(fn, ms)
      timers.push(timer)
      return timer
    }) as typeof setTimeout)
    try {
      const h = harness()
      refuse(h)
      h.res.emit('finish')
      expect(timers.map((t) => t.hasRef())).toEqual([false])
      h.req.emit('end')
    } finally {
      spy.mockRestore()
      timers.forEach((t) => clearTimeout(t))
    }
  })

  it('falls back to destroying the request when the response has no keep-alive field', () => {
    // `shouldKeepAlive` is Node's field and not a documented API. Should a Node release drop it, the
    // refusal must still work exactly as it did before lingering existed rather than throw or hang.
    const res = new FakeResponse()
    delete (res as { shouldKeepAlive?: boolean }).shouldKeepAlive
    const h = harness({}, res)
    refuse(h)
    expect('shouldKeepAlive' in h.res).toBe(false)
    expect(h.req.destroyed).toBe(false)
    h.res.emit('finish')
    expect({ req: h.req.destroyed, ended: h.req.socket.ended }).toEqual({ req: true, ended: false })
  })

  it('keeps nothing it read, neither the refused body nor what it discards', async () => {
    // Lingering keeps the reader's listeners alive for up to the timer. Holding the collected chunks
    // (up to the limit) or the discarded ones through that time would turn every refused upload into
    // a buffer of its own, so both must be collectable while the refusal still lingers.
    setFlagsFromString('--expose-gc')
    const gc = runInNewContext('gc') as () => void
    const h = harness()
    h.run()
    const kept: WeakRef<Buffer>[] = []
    const send = (size: number): void => {
      const chunk = Buffer.alloc(size, 0x61)
      kept.push(new WeakRef(chunk))
      h.req.emit('data', chunk)
    }
    send(LIMIT)
    send(1)
    h.res.emit('finish')
    send(LIMIT)
    // A WeakRef target survives the job it was created in, so the check waits for the next turn.
    await new Promise((resolve) => setImmediate(resolve))
    gc()
    expect(kept.map((ref) => ref.deref() === undefined)).toEqual([true, true, true])
    expect(h.req.socket.destroyed).toBe(false)
    h.req.emit('end')
  })
})

// The same over a real socket, because the failure is a property of TCP and not of the state
// machine: the fakes above cannot show that Node itself would otherwise close the connection.
describe('a refused upload over real HTTP', () => {
  const MAX = 256 * 1024
  const LOOPBACK = '127.0.0.1'

  interface Seen {
    read: number
    flushedAt?: number
    closedAt?: number
    closed: Promise<void>
  }

  let server: Server
  let port: number
  let seen: Seen[]

  async function serve(over: Partial<BoundedBodyOptions> = {}): Promise<void> {
    seen = []
    const reader = boundedBodyReader({
      label: 'realReader',
      maxBytes: MAX,
      message: `test payload exceeds ${MAX} bytes`,
      matches: () => true,
      decode: (text) => text,
      ...over,
    })
    server = createServer((req, res) => {
      const entry: Seen = { read: 0, closed: Promise.resolve() }
      seen.push(entry)
      // Counted beside the reader rather than inside it: the cap is about what reaches the process.
      req.on('data', (chunk: Buffer) => {
        entry.read += chunk.length
      })
      res.once('finish', () => {
        entry.flushedAt = Date.now()
      })
      entry.closed = new Promise((resolve) =>
        req.socket.once('close', () => {
          entry.closedAt = Date.now()
          resolve()
        }),
      )
      reader(req, res, () => res.end('ok'))
    })
    await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve))
    port = (server.address() as AddressInfo).port
  }

  afterEach(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })

  // Node's own client on its own connection, the way `bootstrap.spec.ts` posts: `agent: false` also
  // sends `Connection: close`, the case in which Node would close the socket on its own.
  function post(size: number): Promise<{ status: number; text: string } | { error: string }> {
    return new Promise((resolve) => {
      const r = request({ host: LOOPBACK, port, method: 'POST', agent: false }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }),
        )
      })
      r.on('error', (err: NodeJS.ErrnoException) => resolve({ error: err.code ?? err.message }))
      r.end(Buffer.alloc(size, 0x61))
    })
  }

  it('delivers the 413 to a client that is still sending, every time, then closes', async () => {
    await serve()
    const outcomes: string[] = []
    for (let i = 0; i < 10; i++) {
      const out = await post(MAX * 2.5)
      outcomes.push('error' in out ? out.error : `${out.status} ${JSON.parse(out.text).message}`)
    }
    expect(outcomes).toEqual(Array(10).fill(`413 test payload exceeds ${MAX} bytes`))
    await Promise.all(seen.map((s) => s.closed))
  })

  // A raw socket rather than Node's client, so the upload keeps coming whatever the server answers
  // and the test sees the server's side alone.
  function rawUpload(
    total: number,
    stopAfter = total,
  ): { head: Promise<string>; ended: Promise<boolean>; destroy: () => void } {
    const socket = connect({ host: LOOPBACK, port, allowHalfOpen: true })
    socket.on('error', () => undefined)
    let head = ''
    // Settles on a close as well, with whatever arrived: a reset that ate the 413 then fails the
    // assertion on the head instead of the test's timeout.
    const headSeen = new Promise<string>((resolve) => {
      socket.on('data', (d: Buffer) => {
        head += d.toString('latin1')
        resolve(head)
      })
      socket.once('close', () => resolve(head))
    })
    const ended = new Promise<boolean>((resolve) => {
      socket.once('end', () => resolve(true))
      socket.once('close', () => resolve(false))
    })
    socket.once('connect', () => {
      socket.write(`POST / HTTP/1.1\r\nHost: x\r\nContent-Length: ${total}\r\n\r\n`)
      const chunk = Buffer.alloc(64 * 1024, 0x61)
      let written = 0
      const pump = (): void => {
        while (written < stopAfter && !socket.destroyed) {
          written += chunk.length
          if (!socket.write(chunk)) {
            socket.once('drain', pump)
            return
          }
        }
      }
      pump()
    })
    return { head: headSeen, ended, destroy: () => socket.destroy() }
  }

  it('reads no more than the byte cap past the limit, however much the client sends', async () => {
    const lingerBytes = 64 * 1024
    await serve({ lingerBytes })
    const client = rawUpload(64 * 1024 * 1024)
    // Only the server's side is asserted. A client still sending past the cap is closed on with data
    // unread, which is a reset again, and whether it still shows the 413 is up to its stack: that is
    // the price the cap puts on a sender that would not stop, not a property this test can pin.
    await client.head
    await seen[0].closed
    client.destroy()
    expect(seen[0].flushedAt).toBeDefined()
    // One socket read of slack: the cap is checked per chunk, as the limit is.
    expect(seen[0].read).toBeLessThanOrEqual(MAX + lingerBytes + 2 * 64 * 1024)
  })

  it('half-closes after the 413 and closes a stalled upload once the timer runs out', async () => {
    const lingerMs = 300
    await serve({ lingerMs })
    // Past the limit, then silence: the client neither finishes nor goes away.
    const client = rawUpload(4 * MAX, 2 * MAX)
    expect(await client.head).toMatch(/^HTTP\/1\.1 413 /)
    // The FIN after the 413 is what tells a client the answer is complete.
    expect(await client.ended).toBe(true)
    await seen[0].closed
    client.destroy()
    const lingered = (seen[0].closedAt ?? 0) - (seen[0].flushedAt ?? 0)
    expect(lingered).toBeGreaterThanOrEqual(lingerMs - 50)
    expect(lingered).toBeLessThan(lingerMs + 2000)
  })
})
