import { Logger } from '@nestjs/common'
import type { Pool, PoolClient } from 'pg'
import { pgTestHarness } from '../testing/pg-test-harness'
import {
  IntegrationSettingsStore,
  SETTINGS_WRITE_LOCK_KEY,
  SETTINGS_WRITE_LOCK_SQL,
  type DecideWrite,
  type StoredSettings,
} from './integration-settings.store'
import { IntegrationSettings, type SettingRow } from './integration-settings'

const db = pgTestHarness({ schema: 'integration_settings_store_spec' })
const KEY = Buffer.alloc(32, 7)
const row = (key: SettingRow['key'], value: string): SettingRow => ({
  key,
  value,
  updatedAt: '2026-10-21T10:00:00.000Z',
  updatedBy: 'admin',
})

const bound =
  (origin: string): DecideWrite =>
  () => ({ boundOrigin: origin, rebind: [] })

async function until(check: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('condition not reached in time')
    await new Promise((r) => setTimeout(r, 20))
  }
}

describe('IntegrationSettingsStore', () => {
  let pool: Pool
  let store: IntegrationSettingsStore
  const stops: (() => Promise<void>)[] = []

  beforeAll(async () => {
    await db.setup()
    if (!db.ok) return
    pool = db.pool
    store = new IntegrationSettingsStore(pool, KEY)
    await store.load()
  })
  beforeEach(async () => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
    if (db.ok) await pool.query('delete from integration_setting')
  })
  afterEach(async () => {
    while (stops.length) await stops.pop()!()
    jest.restoreAllMocks()
  })
  afterAll(() => db.teardown())

  it('without a database every write answers 503', async () => {
    const none = new IntegrationSettingsStore(null, KEY)
    await expect(none.save(row('GITLAB_GROUP', 'g'))).rejects.toMatchObject({ status: 503 })
    await expect(none.remove('GITLAB_GROUP')).rejects.toMatchObject({ status: 503 })
  })

  it('round-trips a secret sealed and a plain value in clear', async () => {
    if (!db.ok) return
    await store.save(row('GITLAB_TOKEN', 'glpat-secret'))
    await store.save(row('GITLAB_BASE_URL', 'https://gitlab.example'))
    const raw = await pool.query(`select key, value from integration_setting`)
    const byKey = Object.fromEntries(raw.rows.map((r) => [r.key, r.value]))
    expect(byKey.GITLAB_TOKEN).toBeNull()
    expect(byKey.GITLAB_BASE_URL).toBe('https://gitlab.example')
    const { rows, unrestored } = await store.load()
    expect(unrestored).toEqual([])
    expect(rows).toEqual(
      expect.arrayContaining([
        row('GITLAB_TOKEN', 'glpat-secret'),
        row('GITLAB_BASE_URL', 'https://gitlab.example'),
      ]),
    )
  })

  it("seals a secret's explicit unset ('') too", async () => {
    if (!db.ok) return
    await store.save(row('GITLAB_TOKEN', ''))
    const raw = await pool.query(`select value, ciphertext from integration_setting`)
    expect(raw.rows[0].value).toBeNull()
    expect(raw.rows[0].ciphertext).toBeInstanceOf(Buffer)
    expect((await store.load()).rows).toEqual([row('GITLAB_TOKEN', '')])
  })

  it('a ciphertext copied to another key does not open', async () => {
    if (!db.ok) return
    await store.save(row('GITLAB_TOKEN', 'glpat-secret'))
    await pool.query(
      `insert into integration_setting (key, ciphertext, iv, auth_tag, updated_at, updated_by)
       select 'GITLAB_REVIEW_TOKEN', ciphertext, iv, auth_tag, updated_at, updated_by
         from integration_setting where key = 'GITLAB_TOKEN'`,
    )
    const { rows, unrestored } = await store.load()
    expect(unrestored).toEqual([{ key: 'GITLAB_REVIEW_TOKEN', reason: 'undecryptable' }])
    expect(rows.map((r) => r.key)).not.toContain('GITLAB_REVIEW_TOKEN')
  })

  it('reports a secret row as key-missing without the master key', async () => {
    if (!db.ok) return
    await store.save(row('GITLAB_TOKEN', 'glpat-secret'))
    await store.save(row('GITLAB_GROUP', 'g'))
    const { rows, unrestored } = await new IntegrationSettingsStore(pool, null).load()
    expect(unrestored).toEqual([{ key: 'GITLAB_TOKEN', reason: 'key-missing' }])
    expect(rows.map((r) => r.key)).toEqual(['GITLAB_GROUP'])
  })

  it('remove deletes the row', async () => {
    if (!db.ok) return
    await store.save(row('GITLAB_BASE_URL', 'https://gitlab.example'))
    await store.remove('GITLAB_BASE_URL')
    const { rows } = await store.load()
    expect(rows.map((r) => r.key)).not.toContain('GITLAB_BASE_URL')
  })

  it('records bound origins: on the row, and a binding-only row for an environment secret', async () => {
    if (!db.ok) return
    await store.save(row('GITLAB_TOKEN', 'glpat-secret'), bound('https://old.example'))
    await store.save(row('GITLAB_BASE_URL', 'https://new.example'), () => ({
      rebind: [
        { key: 'GITLAB_TOKEN', origin: 'https://new.example' },
        { key: 'KB_GITLAB_TOKEN', origin: 'https://new.example' },
      ],
    }))
    const { rows, bindings, unrestored } = await store.load()
    expect(unrestored).toEqual([])
    expect(rows.find((r) => r.key === 'GITLAB_TOKEN')).toEqual({
      ...row('GITLAB_TOKEN', 'glpat-secret'),
      boundOrigin: 'https://new.example',
    })
    expect(rows.map((r) => r.key)).not.toContain('KB_GITLAB_TOKEN')
    expect(bindings).toEqual([{ key: 'KB_GITLAB_TOKEN', origin: 'https://new.example' }])

    const settings = new IntegrationSettings([], { KB_GITLAB_TOKEN: 'env-token' })
    await store.refresh(settings)
    expect(settings.source('KB_GITLAB_TOKEN')).toBe('environment')
    expect(settings.boundTo('KB_GITLAB_TOKEN')).toEqual(['https://new.example'])
  })

  it('a full refresh stamps a sent but unbound secret once, never over a recorded binding', async () => {
    if (!db.ok) return
    // A page token from before bindings, and an env token with only a page base URL.
    await store.save(row('GITLAB_BASE_URL', 'https://gl.example'))
    await store.save(row('KB_GITLAB_TOKEN', 'glpat-legacy'))
    await store.save(row('GITLAB_REVIEW_TOKEN', 'r'), bound('https://kept.example'))
    const settings = new IntegrationSettings([], {
      WORKFLOW_GITLAB_TOKEN: 'env-token',
      GITLAB_REVIEW_TOKEN: 'ignored',
    })
    await store.refresh(settings)
    const { rows, bindings } = await store.load()
    expect(rows.find((r) => r.key === 'KB_GITLAB_TOKEN')).toMatchObject({
      value: 'glpat-legacy',
      boundOrigin: 'https://gl.example',
      updatedBy: 'admin',
    })
    expect(rows.find((r) => r.key === 'GITLAB_REVIEW_TOKEN')?.boundOrigin).toBe(
      'https://kept.example',
    )
    expect(bindings).toEqual([{ key: 'WORKFLOW_GITLAB_TOKEN', origin: 'https://gl.example' }])
    expect(settings.boundTo('KB_GITLAB_TOKEN')).toEqual(['https://gl.example'])
    expect(settings.unbound()).toEqual([])
  })

  it('refresh marks a row it cannot open as unrestored, so the env value is not used', async () => {
    if (!db.ok) return
    await store.save(row('WORKFLOW_GITLAB_TOKEN', ''))
    const settings = new IntegrationSettings([], { WORKFLOW_GITLAB_TOKEN: 'env-token' })
    await new IntegrationSettingsStore(pool, null).refresh(settings)
    expect(settings.get('WORKFLOW_GITLAB_TOKEN')).toBeUndefined()
    expect(settings.unrestoredReason('WORKFLOW_GITLAB_TOKEN')).toBe('key-missing')
    expect(Logger.prototype.error).toHaveBeenCalledWith(
      'Setting WORKFLOW_GITLAB_TOKEN could not be restored: key-missing',
    )
  })

  it('a write decides under the write lock, on the rows committed before it took the lock', async () => {
    if (!db.ok) return
    // Another process holds the lock while it binds the environment GITLAB_TOKEN.
    const other = await pool.connect()
    try {
      await other.query('begin')
      await other.query(SETTINGS_WRITE_LOCK_SQL, [SETTINGS_WRITE_LOCK_KEY])
      await other.query(
        `insert into integration_setting (key, bound_origin, updated_at, updated_by)
         values ('GITLAB_TOKEN', 'https://old.example', now(), 'bob')`,
      )
      const seen: StoredSettings[] = []
      const saving = store.save(row('GITLAB_BASE_URL', 'https://new.example'), (current) => {
        seen.push(current)
        return { rebind: [] }
      })
      await new Promise((r) => setTimeout(r, 200))
      expect(seen).toEqual([])
      await other.query('commit')
      await saving
      expect(seen[0].bindings).toEqual([{ key: 'GITLAB_TOKEN', origin: 'https://old.example' }])
    } finally {
      other.release()
    }
  })

  it('two concurrent saves from two processes: the later one decides on the earlier one', async () => {
    if (!db.ok) return
    const storeB = new IntegrationSettingsStore(pool, KEY)
    const seen: Record<string, string[]> = {}
    const decide =
      (name: string): DecideWrite =>
      (current) => {
        seen[name] = current.rows.map((r) => r.key)
        return { rebind: [] }
      }
    await Promise.all([
      store.save(row('GITLAB_TOKEN', 'glpat-secret'), decide('token')),
      storeB.save(row('GITLAB_BASE_URL', 'https://new.example'), decide('host')),
    ])
    const sawOther = [seen.token.includes('GITLAB_BASE_URL'), seen.host.includes('GITLAB_TOKEN')]
    expect(sawOther.sort()).toEqual([false, true])
  })

  it('a decision that throws rolls the write back', async () => {
    if (!db.ok) return
    await expect(
      store.save(row('GITLAB_BASE_URL', 'https://new.example'), () => {
        throw new Error('409')
      }),
    ).rejects.toThrow('409')
    expect((await store.load()).rows).toEqual([])
  })

  // APP_ROLE=api + APP_ROLE=worker: two processes on one database.
  it("a save or reset through one process reaches the other's snapshot, secrets decrypted", async () => {
    if (!db.ok) return
    const a = new IntegrationSettings([], {})
    const b = new IntegrationSettings([], { GITLAB_GROUP: 'env-group' })
    const storeB = new IntegrationSettingsStore(pool, KEY)
    stops.push(await storeB.listen(b))

    await store.save(row('GITLAB_GROUP', 'page-group'))
    await store.save(row('WORKFLOW_WEBHOOK_SECRET', 'hook-secret'))
    await store.refresh(a, 'GITLAB_GROUP')
    expect(a.get('GITLAB_GROUP')).toBe('page-group')
    await until(() => b.get('GITLAB_GROUP') === 'page-group')
    await until(() => b.get('WORKFLOW_WEBHOOK_SECRET') === 'hook-secret')

    await store.remove('GITLAB_GROUP')
    await until(() => b.get('GITLAB_GROUP') === 'env-group')
    expect(b.source('GITLAB_GROUP')).toBe('environment')
  })

  it('after the listener loses its connection it reconnects and re-reads every row', async () => {
    if (!db.ok) return
    const listeners: PoolClient[] = []
    const tracking = {
      query: pool.query.bind(pool),
      connect: async () => {
        const c = await pool.connect()
        listeners.push(c)
        return c
      },
    } as unknown as Pool
    const b = new IntegrationSettings([], {})
    stops.push(await new IntegrationSettingsStore(tracking, KEY).listen(b, 50))
    const pid = (listeners[0] as unknown as { processID: number }).processID
    await pool.query('select pg_terminate_backend($1)', [pid])
    // Written while nobody listens: the notification is lost, the reconnect's full read finds it.
    await store.save(row('GITLAB_GROUP', 'while-down'))
    await until(() => b.get('GITLAB_GROUP') === 'while-down')
    expect(listeners.length).toBeGreaterThan(1)
    expect(Logger.prototype.warn).toHaveBeenCalledWith(
      expect.stringContaining('Settings change listener lost its connection'),
    )
  })
})
