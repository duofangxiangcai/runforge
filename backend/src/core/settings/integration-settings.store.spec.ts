import { ConflictException, Logger } from '@nestjs/common'
import type { Pool } from 'pg'
import { IntegrationSettings } from './integration-settings'
import { IntegrationSettingsStore, SETTINGS_WRITE_LOCK_SQL } from './integration-settings.store'

// The store against a scripted pool: what it asks the database, without one.
function fakePool(answer: (sql: string) => unknown) {
  const query = jest.fn(async (sql: string) => {
    const out = answer(sql)
    if (out instanceof Error) throw out
    return out ?? { rows: [] }
  })
  return { pool: { query } as unknown as Pool, query }
}

const undefinedTable = Object.assign(new Error('relation does not exist'), { code: '42P01' })

describe('IntegrationSettingsStore (scripted pool)', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
  })
  afterEach(() => jest.restoreAllMocks())

  it('the read-only load runs no DDL, and a missing table is no rows', async () => {
    const { pool, query } = fakePool((sql) =>
      /^\s*select/i.test(sql) ? undefinedTable : undefined,
    )
    const store = new IntegrationSettingsStore(pool, null)
    await expect(store.load(undefined, { readOnly: true })).resolves.toEqual({
      rows: [],
      unrestored: [],
      bindings: [],
    })
    expect(query.mock.calls.map(([sql]) => sql).join('\n')).not.toMatch(/create|alter/i)
  })

  it('the read-only load passes any other database error on', async () => {
    const { pool } = fakePool(() => new Error('permission denied'))
    const store = new IntegrationSettingsStore(pool, null)
    await expect(store.load(undefined, { readOnly: true })).rejects.toThrow('permission denied')
  })
})

describe('IntegrationSettingsStore reload', () => {
  const KEY = Buffer.alloc(32, 7)
  const at = new Date('2026-10-21T10:00:00.000Z')
  beforeEach(() => {
    jest.useFakeTimers()
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
  })
  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  it('a failed re-read after a notification is retried until the row is applied', async () => {
    let fail = 2
    const { pool } = fakePool((sql) => {
      if (!/^\s*select \*/i.test(sql)) return undefined
      if (fail-- > 0) return new Error('timeout exceeded when trying to connect')
      return {
        rows: [{ key: 'GITLAB_GROUP', value: 'new-group', updated_at: at, updated_by: 'bob' }],
      }
    })
    const store = new IntegrationSettingsStore(pool, KEY)
    const settings = new IntegrationSettings([], { GITLAB_GROUP: 'old-group' })
    expect(await store.reload(settings, 'GITLAB_GROUP')).toBe(false)
    expect(settings.get('GITLAB_GROUP')).toBe('old-group')
    expect(store.behind()).toEqual(['GITLAB_GROUP'])
    await jest.advanceTimersByTimeAsync(1_000) // first retry fails too
    expect(store.behind()).toEqual(['GITLAB_GROUP'])
    await jest.advanceTimersByTimeAsync(2_000) // the second one (backoff doubled) succeeds
    expect(settings.get('GITLAB_GROUP')).toBe('new-group')
    expect(store.behind()).toEqual([])
    expect(jest.getTimerCount()).toBe(0)
  })
})

describe('IntegrationSettingsStore stop', () => {
  beforeEach(() => {
    jest.useFakeTimers()
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
  })
  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  it('stopping the listener ends the retry loop, a retry already in flight included', async () => {
    let selects = 0
    let failInFlight!: (e: Error) => void
    const query = jest.fn(async (sql: string) => {
      if (!/^\s*select \*/i.test(sql)) return { rows: [] }
      selects++
      if (selects === 1) throw new Error('timeout exceeded when trying to connect')
      // The retry's re-read: still running when the module is destroyed, it fails afterwards.
      return new Promise((_, reject) => (failInFlight = reject))
    })
    const listener = {
      on: jest.fn(),
      query: jest.fn(async () => ({ rows: [] })),
      release: jest.fn(),
    }
    const pool = { query, connect: async () => listener } as unknown as Pool
    const store = new IntegrationSettingsStore(pool, null)
    const settings = new IntegrationSettings([], {})
    const stop = await store.listen(settings)

    expect(await store.reload(settings, 'GITLAB_GROUP')).toBe(false)
    await jest.advanceTimersByTimeAsync(1_000) // the retry starts its re-read
    expect(selects).toBe(2)
    await stop()
    failInFlight(new Error('Cannot use a pool after calling end on the pool'))
    await jest.advanceTimersByTimeAsync(0)
    // A request still draining reloads after the stop: it fails and schedules nothing either.
    query.mockRejectedValue(new Error('Cannot use a pool after calling end on the pool'))
    expect(await store.reload(settings, 'GITLAB_GROUP')).toBe(false)
    await jest.advanceTimersByTimeAsync(60_000 * 3)
    expect(selects).toBe(2)
    expect(jest.getTimerCount()).toBe(0)
    expect(Logger.prototype.warn).not.toHaveBeenCalledWith(
      expect.stringContaining('Settings retry failed'),
    )
  })
})

describe('IntegrationSettingsStore write', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
  })
  afterEach(() => jest.restoreAllMocks())

  function scriptedClient(rollback: () => Promise<unknown>) {
    const client = {
      query: jest.fn(async (sql: string) => (sql === 'rollback' ? rollback() : { rows: [] })),
      release: jest.fn(),
    }
    const pool = { connect: async () => client } as unknown as Pool
    return { client, store: new IntegrationSettingsStore(pool, null) }
  }
  const refuse = () => {
    throw new ConflictException('tokens would move')
  }

  it('takes the write lock of its own schema', async () => {
    const { client, store } = scriptedClient(async () => ({ rows: [] }))
    await store.remove('GITLAB_GROUP')
    expect(client.query).toHaveBeenCalledWith(SETTINGS_WRITE_LOCK_SQL, [expect.any(Number)])
    expect(SETTINGS_WRITE_LOCK_SQL).toContain('current_schema()')
  })

  it('a refused write rolls back and returns its healthy connection to the pool', async () => {
    const { client, store } = scriptedClient(async () => ({ rows: [] }))
    await expect(store.remove('GITLAB_GROUP', refuse)).rejects.toThrow(ConflictException)
    expect(client.release).toHaveBeenCalledTimes(1)
    expect(client.release).toHaveBeenCalledWith()
  })

  it('a write whose rollback fails destroys its connection', async () => {
    const { client, store } = scriptedClient(async () => {
      throw new Error('connection terminated')
    })
    await expect(store.remove('GITLAB_GROUP', refuse)).rejects.toThrow(ConflictException)
    expect(client.release).toHaveBeenCalledWith(expect.any(ConflictException))
  })
})

describe('IntegrationSettingsStore listen after stop', () => {
  beforeEach(() => {
    jest.useFakeTimers()
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
  })
  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  it('a listener started again after a stop retries a failed re-read again', async () => {
    let selects = 0
    const query = jest.fn(async (sql: string) => {
      if (/^\s*select/i.test(sql)) {
        selects++
        throw new Error('database unavailable')
      }
      return { rows: [] }
    })
    const listener = {
      on: jest.fn(),
      query: jest.fn(async () => ({ rows: [] })),
      release: jest.fn(),
    }
    const pool = { query, connect: async () => listener } as unknown as Pool
    const store = new IntegrationSettingsStore(pool, null)
    const settings = new IntegrationSettings([], {})
    await (
      await store.listen(settings)
    )()
    const stop = await store.listen(settings)

    expect(await store.reload(settings, 'GITLAB_GROUP')).toBe(false)
    await jest.advanceTimersByTimeAsync(1_000)
    expect(selects).toBe(2)
    await stop()
  })
})
