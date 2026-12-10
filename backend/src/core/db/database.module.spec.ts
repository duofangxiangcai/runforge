import { appPoolOptions, DEFAULT_DB_POOL_MAX } from './database.module'

const opts = (env: Record<string, string>) =>
  appPoolOptions({
    get: ((key: string, dflt?: string) => env[key] ?? dflt) as never,
  })

describe('appPoolOptions', () => {
  it('defaults to 20 connections', () => {
    expect(opts({}).max).toBe(DEFAULT_DB_POOL_MAX)
    expect(DEFAULT_DB_POOL_MAX).toBe(20)
  })

  it('takes the size from DB_POOL_MAX', () => {
    expect(opts({ DB_POOL_MAX: '35' }).max).toBe(35)
  })

  it.each(['abc', '', '0', '-3', '2.5', '12abc'])('falls back to the default for %p', (raw) => {
    expect(opts({ DB_POOL_MAX: raw }).max).toBe(DEFAULT_DB_POOL_MAX)
  })

  it('bounds statements and idle-in-transaction sessions', () => {
    const o = opts({}) as Record<string, unknown>
    expect(o.statement_timeout).toBe(60_000)
    expect(o.query_timeout).toBe(60_000)
    expect(o.idle_in_transaction_session_timeout).toBe(60_000)
  })
})
