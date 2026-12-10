import { randomUUID } from 'node:crypto'

export const REQUEST_ID_HEADER = 'x-request-id'

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/** Keeps a caller's id only when it is a plain UUID v4; anything else is replaced, never echoed. */
export function resolveRequestId(header: string | string[] | undefined): string {
  return typeof header === 'string' && UUID_V4.test(header) ? header : randomUUID()
}
