import type { LoggingConfig } from './logging.config'
import { configureUserRefKey, userRef } from './user-ref'

const enabled = (key: string): LoggingConfig => ({
  enabled: true,
  level: 'info',
  dir: '/tmp',
  retentionDays: 30,
  fileMaxSize: '100M',
  dirMaxSize: '2G',
  victoriaLogsUrl: 'http://vl',
  userRefKey: Buffer.from(key),
})

describe('userRef', () => {
  it('is a stable 16-hex HMAC of the username under one key', () => {
    configureUserRefKey(enabled('k'.repeat(32)))
    const ref = userRef('anna@example.com')
    expect(ref).toMatch(/^[0-9a-f]{16}$/)
    expect(userRef('anna@example.com')).toBe(ref)
    expect(userRef('bert@example.com')).not.toBe(ref)
  })

  it('changes with the key', () => {
    configureUserRefKey(enabled('k'.repeat(32)))
    const a = userRef('anna')
    configureUserRefKey(enabled('j'.repeat(32)))
    expect(userRef('anna')).not.toBe(a)
  })

  it('with logging off, uses one random key for the whole process', () => {
    configureUserRefKey({ enabled: false, level: 'info' })
    const a = userRef('anna')
    expect(a).toMatch(/^[0-9a-f]{16}$/)
    configureUserRefKey({ enabled: false, level: 'info' })
    expect(userRef('anna')).toBe(a)
  })
})
