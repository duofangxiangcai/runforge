// A live, bidirectional terminal channel handed back by the SSH proxy (DESIGN §5). The gateway bridges
// it to a browser WebSocket: server→client output via `onData`, client→server keystrokes via `write`,
// and PTY resize via `resize`. `onClose` fires when the remote shell ends; `close()` tears it down.
//
// Teardown contract: `onClose` listeners fire exactly once per channel, whichever comes first: the
// remote shell ending, a transport error (there is no separate error channel; an error closes), the
// proxy's `close(sessionId)`, or `close()` here. `close()` itself fires them, so a listener must not
// assume the remote side ended. `close()` is idempotent; it ends the stream, which still flushes
// writes already queued. `resize` takes the PTY size in character cells, integers >= 1; values are
// forwarded as SSH uint32 fields unchecked, so a caller must not pass anything else.
export interface SshChannel {
  onData(listener: (chunk: Buffer) => void): void
  write(data: string | Buffer): void
  resize(cols: number, rows: number): void
  onClose(listener: () => void): void
  close(): void
}
