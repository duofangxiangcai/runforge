import { HostKeyMismatchError, SessionLimitError, type StreamSession } from './contract'
import { fallbackT, type T } from './translate'

// The error frame carries only a message, so the typed refusals are recognised by the backend's
// fixed phrases (terminal.service.ts: "Host key mismatch — refusing to connect", "concurrent-session
// limit", "global session capacity"). A stable code field in the frame would need the gateways to
// send one. This is the only classifier: no REST route opens a session.
function mapError(message: string): Error {
  if (/host key mismatch/i.test(message)) return new HostKeyMismatchError(message)
  if (/session limit|session capacity/i.test(message)) return new SessionLimitError(message)
  return new Error(message)
}

// Open the governed PTY stream and resolve once the server's banner frame arrives (so the store's
// openSession-throws contract is preserved: host-key / limit failures reject here). After resolve the
// returned StreamSession bridges the WebSocket to an xterm: server text/bytes -> onData, keystrokes ->
// send, xterm resize -> resize. Output before the first onData listener is buffered, then flushed.
// `readyOnOpen`: for a stream that sends no banner (the HAC debug terminal, binary output only),
// resolve as soon as the socket is open.
export function openWsSession(
  url: string,
  opts: { readyOnOpen?: boolean } = {},
  t: T = fallbackT,
): Promise<StreamSession> {
  const ws = new WebSocket(url)
  ws.binaryType = 'arraybuffer'

  const listeners: Array<(chunk: string) => void> = []
  const closeListeners: Array<() => void> = []
  const viewerListeners: Array<(count: number) => void> = []
  let buffer: string[] = []
  let closed = false
  let banner = ''
  let viewers = 0

  let fireClosed = false
  const fireClose = () => {
    if (fireClosed) return
    fireClosed = true
    closeListeners.forEach((l) => l())
  }

  const emit = (s: string) => {
    if (listeners.length) listeners.forEach((l) => l(s))
    else buffer.push(s)
  }
  // One streaming decoder for the socket's life: a multi-byte character split across two binary
  // frames must not decode as two replacement characters.
  const decoder = new TextDecoder()
  const decode = (data: unknown): string =>
    typeof data === 'string' ? data : decoder.decode(data as ArrayBuffer, { stream: true })

  const session: StreamSession = {
    kind: 'stream',
    // The stream never learns the server's session id (the banner frame carries only text), and
    // nothing needs it: the socket is the handle, and close() ends the session server-side.
    sessionId: '',
    get banner() {
      return banner
    },
    get closed() {
      return closed
    },
    onData(listener) {
      listeners.push(listener)
      if (buffer.length) {
        const flush = buffer
        buffer = []
        flush.forEach((c) => listener(c))
      }
    },
    onClose(listener) {
      if (closed) {
        listener()
      } else {
        closeListeners.push(listener)
      }
    },
    get viewers() {
      return viewers
    },
    onViewers(listener) {
      viewerListeners.push(listener)
    },
    send(data) {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'input', data }))
    },
    resize(cols, rows) {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'resize', cols, rows }))
    },
    close() {
      closed = true
      ws.close()
    },
  }

  return new Promise<StreamSession>((resolve, reject) => {
    let settled = false
    const ready = () => {
      if (!settled) {
        settled = true
        resolve(session)
      }
    }
    if (opts.readyOnOpen) ws.onopen = ready
    ws.onmessage = (ev) => {
      if (typeof ev.data === 'string') {
        try {
          const j = JSON.parse(ev.data) as {
            type?: string
            data?: string
            message?: string
            count?: number
          }
          if (j.type === 'banner') {
            banner = j.data ?? ''
            emit(banner + '\r\n')
            ready()
            return
          }
          if (j.type === 'error') {
            if (!settled) {
              settled = true
              ws.close()
              reject(mapError(j.message ?? t('terminal.stream.connectionFailed')))
            } else {
              emit(`\r\n[${j.message}]\r\n`)
            }
            return
          }
          if (j.type === 'viewers' && typeof j.count === 'number') {
            viewers = j.count
            viewerListeners.forEach((l) => l(viewers))
            // return, don't fall through to emit() — this control JSON would otherwise be printed
            // onto the terminal screen.
            return
          }
        } catch {
          /* not JSON — fall through as raw text */
        }
      }
      // Output is buffered, never a reason to resolve: only the banner settles the open, so an error
      // frame after early output still rejects with its typed refusal.
      emit(decode(ev.data))
    }
    ws.onclose = (ev: { code: number }) => {
      closed = true
      if (!settled) {
        settled = true
        reject(
          ev.code === 4401 || ev.code === 4403
            ? new Error(t('terminal.stream.notAuthorized'))
            : new Error(t('terminal.stream.sessionClosed')),
        )
      } else {
        emit(`\r\n[${t('terminal.stream.sessionClosed')}]\r\n`)
      }
      fireClose()
    }
    ws.onerror = () => {
      if (!settled) {
        settled = true
        reject(new Error(t('terminal.stream.connectionFailed')))
      }
    }
  })
}
