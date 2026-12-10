import { createHash } from 'node:crypto'

/** Lower-case hex SHA-256 of a string (utf8) or a Buffer. The one implementation of the inline `createHash` chain. */
export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex')
}
