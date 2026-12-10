import { Logger } from '@nestjs/common'
import type { Pool } from 'pg'

import { errorMessage } from '../util/error-message'
const logger = new Logger('SchemaGuard')

// Postgres identifiers can't be parameterized, so validate the schema name before interpolating it
// into DDL / SET statements (guards against a malformed env value, not untrusted user input).
export function assertSafeSchema(schema: string, label = 'DB_SCHEMA'): string {
  if (!/^[A-Za-z_]\w*$/.test(schema)) {
    throw new Error(`Invalid ${label} "${schema}": must be a plain SQL identifier`)
  }
  return schema
}

// The one statement that pins a session to the app schema. Validates the identifier first.
export function searchPathSql(schema: string, label?: string): string {
  return `SET search_path TO "${assertSafeSchema(schema, label)}", public`
}

// The slice of a pooled client the hook touches (a fake in specs).
interface PinnableClient {
  query(sql: string): Promise<unknown>
  end(): Promise<void>
}

// Pins search_path on every NEW physical connection of `pool`.
//
// The SET is issued inside the `connect` handler without awaiting it: node-pg dispatches a client's
// queries FIFO, so it runs ahead of whatever the borrower queries next, and awaiting would not be
// possible anyway (the pool does not wait for 'connect' listeners). What the old fire-and-forget
// `void client.query(...)` got wrong is the rejection: when the connection dropped before the SET
// completed, the unhandled rejection ended the process. Here a failure is logged and the client is
// closed, so the borrower's next query fails on that client instead of silently running against an
// unpinned search_path (the wrong schema), and the pool discards it on release.
//
// Chosen over the `options: -c search_path=…` connection parameter because the KB store receives a
// pool someone else built, and a startup parameter cannot be added to an existing pool.
export function pinSearchPath(pool: Pick<Pool, 'on'>, schema: string, label?: string): void {
  const sql = searchPathSql(schema, label)
  pool.on('connect', (client) => {
    const c = client as unknown as PinnableClient
    c.query(sql).catch((err: unknown) => {
      logger.error(
        `Pinning search_path to "${schema}" failed; closing the connection: ${errorMessage(err)}`,
      )
      c.end().catch(() => undefined)
    })
  })
}
