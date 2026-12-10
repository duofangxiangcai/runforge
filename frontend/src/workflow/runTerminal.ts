import type { StreamSession } from '@/terminal/contract'
import { fallbackT, type T } from '@/terminal/translate'
import { openWsSession } from '@/terminal/wsSession'
import { fetchStreamTicket } from '@/auth/streamTicket'

// Attach to a debug terminal that `terminal.open` (POST /api/actions) opened for one Workspace of a
// Run (HAC D-13.5): the action answers a one-time `streamId`, and the browser attaches within 60 s
// over /api/hac/terminal/stream. Only the person who opened it can attach.
//
// The URL carries a one-time stream ticket fetched for this connection (auth/streamTicket.ts), never
// the session bearer: a WebSocket URL is logged by proxies and kept in history. The stream sends no
// banner (binary output only), so the session is ready once the socket is open.
export async function openDebugTerminalSession(
  streamId: string,
  token: string | null,
  t: T = fallbackT,
): Promise<StreamSession> {
  if (!token) {
    throw new Error(t('terminal.fetch.debugSignInRequired'))
  }
  const ticket = await fetchStreamTicket(token, 'debug-terminal')
  const proto = location.protocol === 'https:' ? 'wss' : 'ws'
  const query = new URLSearchParams({ ticket, streamId })
  return openWsSession(
    `${proto}://${location.host}/api/hac/terminal/stream?${query}`,
    { readyOnOpen: true },
    t,
  )
}
