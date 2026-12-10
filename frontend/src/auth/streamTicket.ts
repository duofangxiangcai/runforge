import { newRequestId } from '@/logs/requestId'

// A one-time stream ticket, for the URL of an EventSource or a WebSocket (neither can carry an
// Authorization header). The URL is logged by proxies and kept in browser history, so it carries this
// ticket and never the session bearer: the ticket is fetched with the bearer in a header, is good
// once, for one kind of stream, for 60 seconds. Fetch one right before every (re)connect; a spent or
// stale ticket is refused.
export type StreamKind = 'notifications' | 'terminal' | 'debug-terminal'

export async function fetchStreamTicket(sessionToken: string, kind: StreamKind): Promise<string> {
  const res = await fetch('/api/auth/stream-ticket', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${sessionToken}`,
      'Content-Type': 'application/json',
      'x-request-id': newRequestId(),
    },
    body: JSON.stringify({ kind }),
  })
  if (!res.ok) throw new Error(`no stream ticket: ${res.status}`)
  const body = (await res.json()) as { ticket?: unknown }
  if (typeof body.ticket !== 'string' || body.ticket === '') {
    throw new Error('no stream ticket in the response')
  }
  return body.ticket
}
