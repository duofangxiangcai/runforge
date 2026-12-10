import type { IncomingMessage, ServerResponse } from 'node:http'

// THE HOLE THIS CLOSES: this state machine was written twice. The wiki event reader in
// `bootstrap.ts` was a near line-for-line copy of the attempt result reader in
// `harness/artifact/artifact-body.ts` - same chunk loop, same byte cap, same 413 document, same
// parsed-body handshake, same deliberately silent error handler - and the newer copy referred to
// its twin by line number twice rather than importing it. Two copies of a buffering reader are two
// places for a fix to land in one of, and the one that misses it is a route that quietly buffers
// without a cap or hangs after a client abort. This package had already answered exactly this
// question once, when the two rollout plan parsers became one reader (`fix/duplicate-plan-parsers`).
//
// What belongs HERE is only the neutral machine. What belongs to a caller stays with the caller:
// which requests it claims, how many bytes it allows, what the refusal says, and what the collected
// text turns into. In particular the wiki reader's route predicate cannot move into a module of its
// own, because it is built from `GLOBAL_PREFIX`, which lives in `bootstrap.ts`: a module importing
// bootstrap while bootstrap imports the reader is a require cycle, and under CommonJS the loser
// reads `GLOBAL_PREFIX` as `undefined` at module load - a route predicate for `/undefined/...` that
// no test would notice, because every test builds its URL from the same broken constant.
//
// WHY A HAND-WRITTEN READER AT ALL: the alternative, `app.useBodyParser('json', { limit })`, is
// GLOBAL. Raising every route in the application to fix two machine-to-machine endpoints widens the
// memory-exhaustion surface of every human-facing route with it. `express.json({ limit })` is out
// for a second reason: `express` is not a declared dependency of this package, it arrives
// transitively through `@nestjs/platform-express`, and importing it would pin production behaviour
// to a package `package.json` does not name.
//
// TWO DELIBERATE OMISSIONS, shared by both callers before this module existed and unchanged by the
// move: there is no early reject on a `content-length` header (a header is a claim, the byte count
// below is the measurement, and a chunked upload sends no such header at all), and there is no
// `aborted` listener (Node emits 'error' on the request for the abort cases these two endpoints
// meet, and the handler below is what answers them). Both are worth revisiting; neither was
// revisited here, because an extraction that also changes behaviour is a behaviour change nobody
// reviewed.

// The request as Express hands it on: `body` is what the next parser reads, `_body` is the flag
// body-parser itself uses for "already parsed".
export type ParsedRequest = IncomingMessage & { body?: unknown; _body?: boolean }
export type Next = (err?: unknown) => void
export type BoundedBodyMiddleware = (req: ParsedRequest, res: ServerResponse, next: Next) => void

export interface BoundedBodyOptions {
  // Everything route-shaped, in one predicate: the method, the path and (where a caller wants it)
  // the content type. Kept as a callback rather than a route pattern because one caller matches a
  // regex over the raw URL and the other compares a path it composes from the global prefix.
  matches: (req: ParsedRequest) => boolean
  // The cap this endpoint declares. Inclusive: a body of exactly this many bytes is accepted.
  maxBytes: number
  // The `message` field of the 413 document. Built by the caller from the same `maxBytes` it passes
  // in, so a refusal names the limit that actually refused it rather than a default.
  message: string
  // What the collected text becomes. One caller keeps the RAW TEXT (so an uploaded document is
  // stored byte-for-byte as it was sent), the other parses it; neither may throw, because a throw
  // here would land in Express's default error handler rather than in a controller.
  decode: (text: string) => unknown
  // Names the returned function. An Express middleware stack and every stack trace through it show
  // function names, and a shared factory returning anonymous closures would make every raised-limit
  // route in the app indistinguishable in a trace.
  label: string
  // How long and how far a refusal lingers (see `refuse` below). Callers leave both alone; they are
  // options so a test can watch the cap and the timer act without uploading megabytes or waiting.
  lingerBytes?: number
  lingerMs?: number
}

// After a 413 the reader keeps reading and DISCARDING the upload, and these bound how long: twice
// the limit in bytes (so an upload up to three times the limit is still read to its end and closes
// cleanly, while the bytes an unauthenticated sender can make this process read stay a fixed
// multiple of the limit; none of them is kept), and five seconds from the flushed 413 (a client
// that stalls or trickles cannot hold the connection open). Whichever comes first closes it.
const LINGER_LIMIT_MULTIPLE = 2
const LINGER_MS = 5_000

// Registered via `app.use()` at bootstrap, which Express applies IMMEDIATELY, while Nest registers
// its own parsers later during `init()`. That ordering is what lets this reader claim its one route
// and leave the framework default in force everywhere else.
export function boundedBodyReader(options: BoundedBodyOptions): BoundedBodyMiddleware {
  const {
    matches,
    maxBytes,
    message,
    decode,
    label,
    lingerBytes = LINGER_LIMIT_MULTIPLE * maxBytes,
    lingerMs = LINGER_MS,
  } = options

  const reader: BoundedBodyMiddleware = (req, res, next) => {
    if (!matches(req)) {
      next()
      return
    }
    let chunks: Buffer[] = []
    let bytes = 0
    // One latch for three endings (refused, read, socket gone), because all three can be raced by
    // frames already in flight: without it a refused request still fires 'end' and resumes.
    let settled = false
    // The linger's state, all of it set by `refuse`: what was discarded so far, whether the upload
    // has ended, and the teardown, which exists only once the 413 has been flushed.
    let refused = false
    let discarded = 0
    let uploadEnded = false
    let stopLingering: (() => void) | undefined

    // The refusal, and the LINGERING CLOSE after it. Destroying the socket as soon as the 413 is
    // flushed, as this reader once did, closes it with the rest of the upload still unread, and a
    // socket closed with unread data sends a reset rather than a FIN. A client stack that discards
    // what it had received on a reset then never shows the 413 at all: Node's client on Windows
    // reported ECONNRESET for most 9 MiB uploads against an 8 MiB limit, against a Linux server
    // too. So the connection is half-closed (the client reads the 413 and then the end of the
    // stream) and the upload is read to its end and dropped, bounded by the byte cap and the timer
    // above, and only then is the socket destroyed, with nothing left unread to provoke the reset.
    const refuse = (): void => {
      settled = true
      refused = true
      // Nothing of a refused body is kept while it lingers: the listeners stay alive up to the
      // timer, and holding up to `maxBytes` per refused upload for that long would be a buffer per
      // sender again.
      chunks = []
      // `shouldKeepAlive` is Node's own field on a response, public in practice but not documented.
      // Left as Node set it, a client that sent `Connection: close` (Node's client without an agent
      // does) gets a `Connection: close` head, and Node then destroys the socket itself once the 413
      // is flushed, the very reset this exists to avoid. It has to be set BEFORE the head is
      // written, which is when Node reads it. Should a Node release drop the field, the guard keeps
      // the refusal exactly as it was before lingering: destroy once flushed.
      const lingers = 'shouldKeepAlive' in res
      if (lingers) res.shouldKeepAlive = true
      // Answered here rather than passed to `next(err)`: middleware registered this early is
      // upstream of Nest's exception filters, so a thrown error reaches Express's default handler,
      // which turns a legible 413 into a 500 with an HTML body.
      res.writeHead(413, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ statusCode: 413, error: 'Payload Too Large', message }))
      // Nothing is torn down before the refusal has been flushed: destroying the socket straight
      // after `end()` can drop the 413 before it is written.
      res.once('finish', () => {
        if (!lingers) {
          req.destroy()
          return
        }
        // The socket and not the request: once the upload has ended the request counts as complete,
        // and destroying a complete request leaves its socket open.
        const socket = req.socket
        socket.end()
        const timer = setTimeout(() => socket.destroy(), lingerMs)
        // A linger is housekeeping for one refused client, so a shutdown does not wait it out.
        timer.unref()
        socket.once('close', () => clearTimeout(timer))
        stopLingering = () => socket.destroy()
        // The upload may have ended, or run past the cap, before the 413 was flushed.
        if (uploadEnded || discarded > lingerBytes) stopLingering()
      })
    }

    req.on('data', (chunk: Buffer) => {
      if (refused) {
        // Lingering: counted and dropped, never kept. Past the cap the connection is closed (once
        // the 413 is out), and a reset at that point costs only a client that kept on sending.
        discarded += chunk.length
        if (discarded > lingerBytes) stopLingering?.()
        return
      }
      if (settled) return
      // The cap is on the SUM and is checked BEFORE the chunk is kept, so an oversized upload is
      // never fully buffered: the process holds at most one frame beyond the limit.
      bytes += chunk.length
      if (bytes > maxBytes) {
        refuse()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      // A refused upload read to its end: nothing is left unread, so closing now is a clean close.
      if (refused) {
        uploadEnded = true
        stopLingering?.()
        return
      }
      if (settled) return
      settled = true
      // `decode` is documented as never throwing, but a throw here is raised INSIDE an event
      // listener with no caller to catch it: Node ends the process, and `next` is never called.
      // Hand it to `next(err)` instead (a 500 from Express's default handler: this middleware sits
      // upstream of Nest's filters, the same reason the 413 above is written by hand).
      let decoded: unknown
      try {
        decoded = decode(Buffer.concat(chunks).toString('utf8'))
      } catch (err) {
        next(err)
        return
      }
      // The handshake, and it happens even for an empty body: with the flag set, Nest's json parser
      // sees a consumed request and steps aside instead of waiting on a stream with no data left.
      // Set only once the decode HAS succeeded: a request marked parsed with no body is unrecoverable.
      req.body = decoded
      req._body = true
      next()
    })
    // A sender dropping the connection mid-POST leaves nothing to answer and nothing to hand on, so
    // going quiet is the whole handling; the latch keeps a trailing 'end' off a dead request.
    req.on('error', () => {
      settled = true
    })
  }

  // `name` is configurable on a function, so this is the one way to give a factory-built middleware
  // the name the hand-written one had.
  Object.defineProperty(reader, 'name', { value: label })
  return reader
}
