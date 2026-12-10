import { Client, type ClientConfig } from 'pg'
import { pgTestConfig, pgTestHarness } from '../testing/pg-test-harness'
import { AI_GATEWAY_SETTING_TABLE } from './gateway-ddl'
import { InstanceLock } from './instance-lock'

// The instance lock against a real Postgres: one holder per schema, automatic re-acquire, and the
// takeover that may only ever terminate a stale holder's own session (heartbeat older than 60 s).
const db = pgTestHarness({ schema: 'ai_lock_spec' })
const other = pgTestHarness({ schema: 'ai_lock_other_spec' })
const SCHEMA = 'ai_lock_spec'

jest.setTimeout(60_000)

const until = async (cond: () => boolean, ms: number): Promise<boolean> => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (cond()) return true
    await new Promise((r) => setTimeout(r, 100))
  }
  return cond()
}

// A raw session standing in for another backend (an old process, a stale holder).
async function rawSession(schema = SCHEMA): Promise<Client> {
  const c = new Client({ ...pgTestConfig(), options: `-c search_path=${schema}` })
  c.on('error', () => undefined)
  await c.connect()
  return c
}

async function holdAs(c: Client, heartbeatAgeS: number | null): Promise<number> {
  await c.query(`select pg_advisory_lock(hashtext('ai-gateway:' || $1::text))`, [SCHEMA])
  const pid = (await c.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0].pid
  await c.query(
    `insert into ai_gateway_setting (id, instance_holder, instance_backend_pid, instance_heartbeat_at)
     values (1, 'old:1', $1, case when $2::int is null then null else now() - make_interval(secs => $2::int) end)
     on conflict (id) do update set instance_holder = excluded.instance_holder,
       instance_backend_pid = excluded.instance_backend_pid,
       instance_heartbeat_at = excluded.instance_heartbeat_at`,
    [pid, heartbeatAgeS],
  )
  return pid
}

const alive = async (c: Client): Promise<boolean> =>
  c.query('select 1').then(
    () => true,
    () => false,
  )

describe('InstanceLock (Postgres)', () => {
  const locks: InstanceLock[] = []
  const raws: Client[] = []
  const lock = (schema = SCHEMA, newClient?: (c: ClientConfig) => Client): InstanceLock => {
    const l = new InstanceLock(pgTestConfig(), schema, newClient ? { newClient } : {})
    locks.push(l)
    return l
  }
  const raw = async (schema?: string): Promise<Client> => {
    const c = await rawSession(schema)
    raws.push(c)
    return c
  }

  beforeAll(async () => {
    await db.setup()
    await other.setup()
    if (!db.ok) return
    await db.pool.query(AI_GATEWAY_SETTING_TABLE)
    await other.pool.query(AI_GATEWAY_SETTING_TABLE)
  })
  afterEach(async () => {
    for (const l of locks.splice(0)) await l.stop()
    for (const c of raws.splice(0)) await c.end().catch(() => undefined)
    if (db.ok) await db.pool.query('delete from ai_gateway_setting')
  })
  afterAll(async () => {
    await db.teardown()
    await other.teardown()
  })

  it('two instances on one schema: exactly one holder', async () => {
    if (!db.ok) return
    const a = lock()
    const b = lock()
    await a.start()
    await b.start()
    expect([a.isHolder(), b.isHolder()]).toEqual([true, false])
    expect(a.firstAcquisition()).toBe(true)
    const h = await b.holder()
    expect(h?.hostPid).toMatch(/:\d+$/)
    expect(h?.heartbeatAt).toBeInstanceOf(Date)
  })

  it('the old session ends after 8 s: the other becomes the holder without a restart', async () => {
    if (!db.ok) return
    const old = await raw()
    await holdAs(old, 0)
    const b = lock()
    await b.start()
    expect(b.isHolder()).toBe(false)
    setTimeout(() => void old.end(), 8_000)
    expect(await until(() => b.isHolder(), 8_000 + 7_000)).toBe(true)
    expect(b.firstAcquisition()).toBe(true)
  })

  it('DB unreachable for 20 s: holder again within 15 s of its return, as a re-acquire', async () => {
    if (!db.ok) return
    let down = false
    const a = lock(SCHEMA, (config) =>
      // While "down", the client points at a refusing port: the same failure as a DB outage.
      down ? new Client({ ...config, host: '127.0.0.1', port: 1 }) : new Client(config),
    )
    const firsts: boolean[] = []
    a.onAcquire((first) => {
      firsts.push(first)
      return Promise.resolve()
    })
    await a.start()
    const pid = (await a.holder())?.backendPid
    down = true
    await db.pool.query('select pg_terminate_backend($1)', [pid])
    expect(await until(() => !a.isHolder(), 11_000)).toBe(true)
    await new Promise((r) => setTimeout(r, 20_000 - 11_000))
    down = false
    expect(await until(() => a.isHolder(), 15_000)).toBe(true)
    expect(a.firstAcquisition()).toBe(false)
    expect(firsts).toEqual([true, false])
  })

  it('takeover of a holder whose heartbeat is 5 s old: holder-alive, the holder session untouched', async () => {
    if (!db.ok) return
    const old = await raw()
    await holdAs(old, 5)
    const b = lock()
    await b.start()
    expect(await b.takeOver('spec')).toBe('holder-alive')
    expect(b.isHolder()).toBe(false)
    expect(await alive(old)).toBe(true)
  })

  it('takeover of a holder whose heartbeat is 90 s old: terminated, and the taker is the holder on return', async () => {
    if (!db.ok) return
    const old = await raw()
    await holdAs(old, 90)
    const b = lock()
    await b.start()
    expect(await b.takeOver('spec')).toBe('taken')
    expect(b.isHolder()).toBe(true)
    expect(await alive(old)).toBe(false)
    expect((await b.holder())?.hostPid).not.toBe('old:1')
  })

  it('a stale row naming a session that holds another key, not this one: nothing is terminated', async () => {
    if (!db.ok) return
    const old = await raw()
    await holdAs(old, 90)
    // The row points at a live session holding ANOTHER schema's gateway key: neither the pid gate
    // (stored pid = this key's holder) nor the key filter may let it be terminated.
    const foreign = await raw()
    await foreign.query(`select pg_advisory_lock(hashtext('ai-gateway:' || $1::text))`, [
      'ai_lock_other_spec',
    ])
    const foreignPid = (await foreign.query<{ pid: number }>('select pg_backend_pid() as pid'))
      .rows[0].pid
    await db.pool.query('update ai_gateway_setting set instance_backend_pid = $1', [foreignPid])
    const b = lock()
    await b.start()
    expect(await b.takeOver('spec')).toBe('holder-alive')
    expect(await alive(old)).toBe(true)
    expect(await alive(foreign)).toBe(true)
  })

  it('a holder without any heartbeat is never stale', async () => {
    if (!db.ok) return
    const old = await raw()
    await holdAs(old, null)
    const b = lock()
    await b.start()
    expect(await b.takeOver('spec')).toBe('holder-alive')
    expect(await alive(old)).toBe(true)
  })

  it('two different DB_SCHEMA values: both holders', async () => {
    if (!db.ok || !other.ok) return
    const a = lock(SCHEMA)
    const b = lock('ai_lock_other_spec')
    await a.start()
    await b.start()
    expect([a.isHolder(), b.isHolder()]).toEqual([true, true])
  })
})
