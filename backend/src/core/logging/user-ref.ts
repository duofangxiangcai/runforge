import { createHmac, randomBytes } from 'node:crypto'
import type { LoggingConfig } from './logging.config'

// With the switch off there is no configured key: refs then group by user within this process
// only and cannot be joined across restarts. Kept for the process, so a second configure call
// (another test module, a re-created app) does not change the refs already written.
const processKey = randomBytes(32)
let key: Buffer = processKey

/** Called once by `LoggingModule.forRoot`. */
export function configureUserRefKey(config: LoggingConfig): void {
  key = config.enabled ? config.userRefKey : processKey
}

/** The pseudonym logged in place of a username (which is an email for SSO logins). */
export function userRef(username: string): string {
  return createHmac('sha256', key).update(username).digest('hex').slice(0, 16)
}
