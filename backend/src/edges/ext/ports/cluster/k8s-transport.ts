import { Agent, request as httpsRequest } from 'node:https'
import type { RequestOptions } from 'node:https'
import type { Readable } from 'node:stream'
import { WebSocket } from 'ws'

export interface K8sRequestSpec {
  method: 'GET' | 'POST' | 'DELETE' | 'PATCH'
  path: string
  body?: unknown
}
export interface K8sResponse {
  status: number
  body: string
}
// Cannot connect / TLS failure / DNS: always rejects, never returns a status code.
export type K8sRequestFn = (spec: K8sRequestSpec) => Promise<K8sResponse>
export interface ExecSocket {
  onFrame(cb: (frame: Buffer) => void): void
  onClose(cb: () => void): void
  onError(cb: (err: Error) => void): void
  send(channel: number, payload: Buffer): void
  close(): void
}
export type ExecSocketOpener = (path: string) => ExecSocket
import type { K8sConnection } from './k8s-connection'

// Copied from harness/workspace/k8s-transport.ts (old project); the transport behind ClusterPort.
// The real transport for `K8sApiAdapter`. This file is the **only** piece of code in the whole
// component without unit tests, so it has been squeezed down to nothing but "hand the parameters
// to node:https / ws": everything that can be turned into a decision (URL assembly, TLS options,
// request headers, frame semantics) has already been pushed into `buildRequestOptions` /
// `execWebSocketUrl` (pure functions, with tests) or into the adapter.
//
// Why not the global `fetch` (the approach the repository already uses in
// gitlab-publish.adapter): k3s's API server uses a self-signed CA, and the kubeconfig gives us a
// client certificate. To make Node's fetch carry ca/cert/key you have to pass undici's
// `dispatcher`, and Node 22 does not expose undici as a public module. `node:https` takes those
// three directly. The shape of the injection point (one function + unit tests pinning the request
// shape) is the same as that precedent; only the client underneath is different.

const JSON_CONTENT_TYPE = 'application/json'

// FIX ROUND 1 / CRITICAL 1. `node:https` has **no default request timeout**, and `req.on('error')`
// does not fire for a peer that is alive at TCP level but silent — a stalled flow leaves the promise
// pending forever. That single hang propagates: getJob → assertStillRunning → readFile →
// collectIfReported → currentAttempt → runPass, so `sweep()` never reaches its
// `finally { await this.lock.release() }`. The sweep lock is a **session-level** advisory lock held
// on one checked-out client, so after one hang every later tick on every replica returns at the
// "another replica holds the lock" debug line and the whole workflow engine is dead until restart.
//
// 30s, chosen against three numbers rather than by feel:
//   · the sweep cadence is 5 minutes (`DEFAULT_SWEEP_MINUTES`), so even a handful of stalled calls
//     in one pass cannot outlast a tick — the budget has to be *comfortably* under the cadence, not
//     merely under it, because a pass makes one getJob per running attempt, sequentially;
//   · kube-apiserver's own `--request-timeout` defaults to 1m, so anything the server was ever
//     going to answer arrives well inside 30s — this can only fire on a flow that is already dead;
//   · a healthy k3s answers these calls (GET/POST/DELETE on one object, no watch) in single-digit
//     milliseconds on a LAN, so 30s is three orders of magnitude of headroom.
// Timing out is also the *correct* classification for free: `destroy(err)` surfaces through
// `req.on('error')` → `send()`'s catch → `SubstrateUnreachable` → the collector reports
// `still-running` and retries next tick, which is exactly "we learned nothing about this attempt".
export const K8S_REQUEST_TIMEOUT_MS = 30_000

// m6. Response chunks used to accumulate with no cap: a large `listJobs` — or an unbounded body
// from something that is not the API server at all (a proxy streaming an error page) — is an OOM
// path that takes the whole backend down. A JobList for a namespace we are allowed to fill is
// kilobytes; 16 MiB is far past anything legitimate and far below "process dies".
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024

// m5. Both halves of this file must agree about what a server URL may be, and the answer is https
// only. `node:https` physically cannot speak `http:` (`Protocol http: not supported`), and the
// WebSocket half used to happily downgrade to `ws:` — which would put the bearer token, the client
// certificate exchange and everything the API server returns on the wire in the clear. Refuse once,
// in one place, and refuse at assembly time (see `createHttpsRequest` / `createExecSocketOpener`)
// rather than on the first request.
function serverUrl(conn: K8sConnection): URL {
  const url = new URL(conn.server)
  if (url.protocol !== 'https:') {
    // Names the scheme and the host, never `conn.server` verbatim: a URL is one of the few config
    // strings that can legally carry `user:password@`, and this string reaches an error-level log.
    throw new Error(
      `the Kubernetes API server URL must use https (the configured server is "${url.protocol}" ` +
        `to ${url.host}) — this adapter authenticates with a bearer token or a client certificate ` +
        'and will not send either over an unencrypted connection',
    )
  }
  return url
}

export function buildRequestOptions(conn: K8sConnection, spec: K8sRequestSpec): RequestOptions {
  const url = serverUrl(conn)
  const headers: Record<string, string> = { Accept: JSON_CONTENT_TYPE }
  if (conn.token) headers.Authorization = `Bearer ${conn.token}`
  if (spec.body !== undefined) headers['Content-Type'] = JSON_CONTENT_TYPE
  return {
    protocol: url.protocol,
    hostname: url.hostname,
    // `serverUrl` has already refused every scheme but https.
    port: url.port || 443,
    method: spec.method,
    path: spec.path,
    headers,
    ca: conn.ca,
    cert: conn.clientCert,
    key: conn.clientKey,
    // Verification is only switched off when the kubeconfig explicitly says
    // insecure-skip-tls-verify: true. The default has to be on — a client that silently does not
    // verify certificates looks exactly like one that does.
    rejectUnauthorized: !conn.insecureSkipTlsVerify,
  }
}

// FIX ROUND 2 / E. The one safe rendering of a server URL for a log line. `conn.server` reaches an
// error-level AND a log-level boot line (`harness.bindings.ts`), and a URL is one of the few config
// strings that can legally carry `user:password@` — a kubeconfig with
// `server: https://svc:s3cr3t@203.0.113.10:6443` used to print the password verbatim on the SUCCESS
// path. m5 already closed the refusal path; this closes the other one. Never throws: it is called
// while building a log line, and a log line must not be able to change control flow.
export function displayServer(server: string): string {
  try {
    const url = new URL(server)
    return `${url.protocol}//${url.host}`
  } catch {
    return '(an unparseable server URL)'
  }
}

export function execWebSocketUrl(conn: K8sConnection, path: string): string {
  const url = serverUrl(conn)
  // path already carries the query string, and every segment of it has been encoded; concatenate
  // strings, do not let URL parse it a second time.
  return `${url.origin.replace(/^https/, 'wss')}${path}`
}

// The decision part of m6, extracted into a function that takes any readable stream — the rule of
// this file is "push everything that can be turned into a decision somewhere testable", and "how
// much may be accumulated before accumulating has to stop" is exactly such a decision. `abort` is
// supplied by the caller: how the connection is torn down is the transport's business, not this
// function's.
export function collectResponseBody(
  stream: Readable,
  maxBytes: number,
  abort: () => void,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let abandoned = false
    stream.on('data', (chunk: Buffer) => {
      if (abandoned) return
      size += chunk.length
      if (size > maxBytes) {
        // Once the ceiling is exceeded, give up on the spot and **tear the connection down** —
        // continuing to accumulate is an OOM path that takes the whole backend with it, and
        // whatever parses out of a truncated body is more dangerous than nothing at all.
        // Reject BEFORE tearing down: `abort` may make the stream emit 'error' synchronously, and
        // whichever settles first wins, so the oversize reason has to be the first.
        abandoned = true
        reject(
          new Error(
            `the response body exceeded ${maxBytes} bytes and was abandoned; whatever answered ` +
              'is not returning a Kubernetes object',
          ),
        )
        abort()
        return
      }
      chunks.push(chunk)
    })
    stream.on('end', () => {
      if (!abandoned) resolve(Buffer.concat(chunks).toString('utf8'))
    })
    // The response broke off halfway through — whatever parses out of half a body is more
    // dangerous than nothing at all. Throw it upwards as a transport failure; the adapter will
    // translate it into SubstrateUnreachable.
    stream.on('error', reject)
  })
}

// How the bearer token is obtained for ONE request. The default keeps the historical behaviour
// (whatever `resolveK8sConnection` saw), and the in-cluster path hands in `tokenReader(conn, ...)`
// so that the kubelet's hourly rotation of the projected token cannot turn every call into a 401
// an hour after the Pod started. The transport does not read files itself — this file has no unit
// tests, which is exactly why the deciding part lives in `k8s-connection.ts`.
export type TokenSource = () => string | undefined

export function createHttpsRequest(
  conn: K8sConnection,
  timeoutMs: number = K8S_REQUEST_TIMEOUT_MS,
  maxResponseBytes: number = MAX_RESPONSE_BYTES,
  token: TokenSource = () => conn.token,
): K8sRequestFn {
  // Validate the server URL already at assembly time: an http:// server is a start-up
  // configuration error here (the module records it as "K8s API: unbound" and degrades to the
  // mock), not a runtime surprise rediscovered on every single request.
  serverUrl(conn)
  // One attempt hits the API server several times per sweep; keepAlive saves the TLS handshake
  // each time.
  const agent = new Agent({
    keepAlive: true,
    // keepAlive's idle sockets need a ceiling just as much: a long-lived connection that
    // conntrack/NAT has evicted looks perfectly normal from this end, and the next request that
    // reuses it will hang on a flow that will never answer.
    timeout: timeoutMs,
    ca: conn.ca,
    cert: conn.clientCert,
    key: conn.clientKey,
    rejectUnauthorized: !conn.insecureSkipTlsVerify,
  })
  return (spec) =>
    new Promise((resolve, reject) => {
      const payload = spec.body === undefined ? undefined : JSON.stringify(spec.body)
      // FIX ROUND 2 / A. The timer below is cleared on **both** outcomes. Leaking it would keep a
      // 30s handle alive per request; unref'ing it as well means a pending one can never be the
      // reason the process refuses to exit (it matters in tests, and on shutdown).
      let deadline: ReturnType<typeof setTimeout> | undefined
      const clear = (): void => {
        if (deadline !== undefined) clearTimeout(deadline)
        deadline = undefined
      }
      const succeed = (res: { status: number; body: string }): void => {
        clear()
        resolve(res)
      }
      const fail = (err: unknown): void => {
        clear()
        reject(err)
      }
      const req = httpsRequest(
        { ...buildRequestOptions({ ...conn, token: token() }, spec), agent, timeout: timeoutMs },
        (res) => {
          collectResponseBody(res, maxResponseBytes, () => {
            res.destroy()
            req.destroy()
          }).then((body) => succeed({ status: res.statusCode ?? 0, body }), fail)
        },
      )
      // FIX ROUND 2 / A. A **total** budget, on top of the socket-level one below. Node's `timeout`
      // option is `socket.setTimeout`, i.e. an INACTIVITY timer: every byte received resets it. So
      // the socket alarm only ever fires against total silence. A peer that emits anything at all
      // inside each window — a proxy slow-streaming an error page, a congested path delivering one
      // retransmitted segment per window — reproduces CRITICAL 1 exactly: the promise never
      // settles, and through getJob → currentAttempt → runPass, `sweep()` never reaches its
      // `finally { await this.lock.release() }`, so the session-level advisory lock is held forever
      // and the workflow engine is dead on every replica until a restart. Verified hermetically
      // against a loopback server dribbling one byte per interval (see the spec).
      deadline = setTimeout(() => {
        req.destroy(
          new Error(
            `the Kubernetes API server did not complete ${spec.method} within ${timeoutMs}ms`,
          ),
        )
      }, timeoutMs)
      deadline.unref?.()
      // CRITICAL 1. `timeout` only installs an alarm clock on the socket, **it does not terminate
      // the request by itself** — without this handler the promise stays pending forever even
      // after the event has fired. `destroy(err)` goes through `req.on('error')`, so this path has
      // exactly the same shape as "cannot connect", and the adapter translates it into
      // SubstrateUnreachable. Keep it: it releases a genuinely silent connection earlier than the
      // total budget does, and the two cover different failure forms.
      req.on('timeout', () => {
        req.destroy(new Error(`no response from the Kubernetes API server within ${timeoutMs}ms`))
      })
      req.on('error', fail)
      if (payload !== undefined) req.write(payload)
      req.end()
    })
}

// "Build an ExecSocket from an already connected ws" is extracted so that the unit tests
// (`fakeSocketRecording`) can pin the frame format of `send()` without actually performing a
// WebSocket upgrade.
export function execSocketFrom(socket: WebSocket): ExecSocket {
  return {
    onFrame: (cb) => socket.on('message', (data: Buffer) => cb(Buffer.from(data))),
    onClose: (cb) => socket.on('close', () => cb()),
    onError: (cb) => socket.on('error', (err: Error) => cb(err)),
    send: (channel, payload) => {
      // Drop it if not connected. Throwing would bubble up through the hub into "one person's
      // single keystroke blew up everybody's session".
      if (socket.readyState !== socket.OPEN) return
      socket.send(Buffer.concat([Buffer.from([channel]), payload]))
    },
    // An interactive shell has no endpoint of the kind exec()/streamExec() have, where the server
    // finishes sending the status frame and the stream closes by itself — the only way to make
    // that shell process inside the Pod exit is for this end to disconnect on its own. Calling
    // ws's own close() is enough: readyState leaves OPEN immediately, the send() guard above takes
    // effect with it, and writes after close never reach the wire.
    close: () => socket.close(),
  }
}

// family 8 ("an outbound call has no timeout"). `new WebSocket(...)` returns immediately and `ws`
// installs no connect timeout of its own: a peer that accepts the TCP connection but never completes
// the TLS handshake or the HTTP Upgrade (exactly the CRITICAL-1 shape `createHttpsRequest` above was
// fixed against, just on the exec leg) leaves the socket in CONNECTING forever. Neither
// `streamExec`'s promise (K8sApiAdapter) nor an interactive session's `onClose` ever fires in that
// case. Reuses K8S_REQUEST_TIMEOUT_MS as its default — same server, same peer, same reasoning —
// rather than a second unexplained number; still overridable per caller like `createHttpsRequest`'s
// own `timeoutMs` parameter.
export function createExecSocketOpener(
  conn: K8sConnection,
  timeoutMs: number = K8S_REQUEST_TIMEOUT_MS,
  token: TokenSource = () => conn.token,
): ExecSocketOpener {
  serverUrl(conn)
  return (path: string): ExecSocket => {
    // Resolved per upgrade for the same reason as per request above: a long-lived process opens
    // exec sockets hours after boot, when the token it was born with is long expired.
    const bearer = token()
    const socket = new WebSocket(execWebSocketUrl(conn, path), ['v4.channel.k8s.io'], {
      ca: conn.ca,
      cert: conn.clientCert,
      key: conn.clientKey,
      rejectUnauthorized: !conn.insecureSkipTlsVerify,
      headers: bearer ? { Authorization: `Bearer ${bearer}` } : undefined,
    })
    // `terminate()` on a still-CONNECTING socket aborts the handshake and emits both `error` and
    // `close` (ws's own `abortHandshake`), which is exactly what `execSocketFrom`'s `onError` /
    // `onClose` listeners need — the caller registers those synchronously right after this function
    // returns, so a timer firing later always finds them attached.
    const connectDeadline = setTimeout(() => {
      if (socket.readyState === WebSocket.CONNECTING) {
        socket.terminate()
      }
    }, timeoutMs)
    connectDeadline.unref?.()
    const clearDeadline = (): void => clearTimeout(connectDeadline)
    socket.once('open', clearDeadline)
    socket.once('close', clearDeadline)
    socket.once('error', clearDeadline)
    return execSocketFrom(socket)
  }
}
