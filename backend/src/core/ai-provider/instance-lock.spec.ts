import { EventEmitter } from 'node:events'
import type { ClientConfig } from 'pg'
import { InstanceLock } from './instance-lock'

// The constants, verbatim from the plan (lock retry 5 s, heartbeat 10 s, takeover only past 60 s).
const LOCK_RETRY_MS = 5_000
const HEARTBEAT_MS = 10_000
const TAKEOVER_STALE_S = 60

// The lock's state machine against a scripted client; the SQL semantics are pinned by
// instance-lock.pg.spec.ts against a real Postgres.

interface World {
  /** Connect attempts fail while true (the DB is down). */
  down: boolean
  /** What pg_try_advisory_lock answers. */
  lockFree: boolean
  /** The heartbeat / holder-row write fails while true. */
  writeFails: boolean
  /** The row the takeover statement returns, or none (no session holds the key). */
  takeoverRow?: { pid: number; terminated: boolean }
  /** pg_terminate_backend raises (the role may not terminate that session). */
  terminateError?: string
  sql: string[]
  clients: FakeClient[]
}

class FakeClient extends EventEmitter {
  ended = false
  config: ClientConfig
  constructor(
    private readonly w: World,
    config: ClientConfig,
  ) {
    super()
    this.config = config
  }
  connect(): Promise<void> {
    return this.w.down ? Promise.reject(new Error('ECONNREFUSED')) : Promise.resolve()
  }
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[]; rowCount: number }> {
    this.w.sql.push(sql)
    if (this.ended || this.w.down) return Promise.reject(new Error('Connection terminated'))
    if (/pg_try_advisory_lock/.test(sql)) {
      const locked = this.w.lockFree
      if (locked) this.w.lockFree = false
      return Promise.resolve({ rows: [{ locked }], rowCount: 1 })
    }
    if (/insert into ai_gateway_setting/.test(sql)) {
      return this.w.writeFails
        ? Promise.reject(new Error('write failed'))
        : Promise.resolve({ rows: [], rowCount: 1 })
    }
    if (/pg_terminate_backend/.test(sql)) {
      expect(params).toEqual(['app_x', TAKEOVER_STALE_S])
      if (this.w.terminateError) return Promise.reject(new Error(this.w.terminateError))
      const row = this.w.takeoverRow
      if (row?.terminated) this.w.lockFree = true
      return Promise.resolve({ rows: row ? [row] : [], rowCount: row ? 1 : 0 })
    }
    if (/from ai_gateway_setting/.test(sql)) {
      return Promise.resolve({
        rows: [{ host_pid: 'h:1', backend_pid: 42, heartbeat_at: new Date(0) }],
        rowCount: 1,
      })
    }
    return Promise.resolve({ rows: [], rowCount: 0 })
  }
  end(): Promise<void> {
    this.ended = true
    return Promise.resolve()
  }
}

function setup(over: Partial<World> = {}) {
  const w: World = { down: false, lockFree: true, writeFails: false, sql: [], clients: [], ...over }
  const acquired: boolean[] = []
  const lock = new InstanceLock({ host: 'db', port: 5432 }, 'app_x', {
    hostPid: 'me:7',
    newClient: (config) => {
      const c = new FakeClient(w, config)
      w.clients.push(c)
      return c as never
    },
  })
  lock.onAcquire((first) => {
    acquired.push(first)
    return Promise.resolve()
  })
  return { w, lock, acquired }
}

describe('InstanceLock', () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  it('takes the lock on a dedicated keepAlive client pinned to the schema, with session keepalives', async () => {
    const { w, lock, acquired } = setup()
    await lock.start()
    expect(lock.isHolder()).toBe(true)
    expect(lock.firstAcquisition()).toBe(true)
    expect(acquired).toEqual([true])
    expect(w.clients[0].config).toMatchObject({ host: 'db', keepAlive: true })
    const setup0 = w.sql[0]
    expect(setup0).toContain('SET search_path TO "app_x", public')
    expect(setup0).toContain('SET tcp_keepalives_idle = 30')
    expect(setup0).toContain('SET tcp_keepalives_interval = 10')
    expect(setup0).toContain('SET tcp_keepalives_count = 3')
    await lock.stop()
  })

  it('a non-holder retries every 5 s and becomes the holder when the session ends', async () => {
    const { w, lock, acquired } = setup({ lockFree: false })
    await lock.start()
    expect(lock.isHolder()).toBe(false)
    await jest.advanceTimersByTimeAsync(LOCK_RETRY_MS)
    expect(lock.isHolder()).toBe(false)
    w.lockFree = true
    await jest.advanceTimersByTimeAsync(LOCK_RETRY_MS)
    expect(lock.isHolder()).toBe(true)
    expect(acquired).toEqual([true])
    expect(w.clients).toHaveLength(1)
    await lock.stop()
  })

  it('writes the heartbeat every 10 s while holding', async () => {
    const { w, lock } = setup()
    await lock.start()
    const writes = () => w.sql.filter((s) => s.includes('insert into ai_gateway_setting')).length
    expect(writes()).toBe(1)
    await jest.advanceTimersByTimeAsync(HEARTBEAT_MS * 3)
    expect(writes()).toBe(4)
    await lock.stop()
  })

  it('a failed heartbeat drops the holder; the DB back after 20 s means holder again within 15 s, not first', async () => {
    const { w, lock, acquired } = setup()
    await lock.start()
    w.down = true
    await jest.advanceTimersByTimeAsync(HEARTBEAT_MS)
    expect(lock.isHolder()).toBe(false)
    expect(w.clients[0].ended).toBe(true)
    await jest.advanceTimersByTimeAsync(20_000 - HEARTBEAT_MS)
    expect(lock.isHolder()).toBe(false)
    w.down = false
    w.lockFree = true
    await jest.advanceTimersByTimeAsync(15_000)
    expect(lock.isHolder()).toBe(true)
    expect(lock.firstAcquisition()).toBe(false)
    expect(acquired).toEqual([true, false])
    await lock.stop()
  })

  it('a connection error event drops the holder and the client', async () => {
    const { w, lock } = setup()
    await lock.start()
    w.clients[0].emit('error', new Error('terminating connection due to administrator command'))
    expect(lock.isHolder()).toBe(false)
    expect(w.clients[0].ended).toBe(true)
    await lock.stop()
  })

  it('a connect failure reads as "not now", never as a rejection', async () => {
    const { lock } = setup({ down: true })
    await expect(lock.start()).resolves.toBeUndefined()
    expect(lock.isHolder()).toBe(false)
    await lock.stop()
  })

  it('a failing acquire callback gives the lock back, and the next acquisition is still the first', async () => {
    const { w, lock } = setup()
    const firsts: boolean[] = []
    let fail = true
    lock.onAcquire((first) => {
      firsts.push(first)
      return fail ? Promise.reject(new Error('sweep failed')) : Promise.resolve()
    })
    await lock.start()
    expect(lock.isHolder()).toBe(false)
    expect(w.clients[0].ended).toBe(true)
    fail = false
    w.lockFree = true
    await jest.advanceTimersByTimeAsync(LOCK_RETRY_MS)
    expect(lock.isHolder()).toBe(true)
    expect(firsts).toEqual([true, true])
    await lock.stop()
  })

  it('a holder row that cannot be written is not a holding', async () => {
    const { w, lock, acquired } = setup({ writeFails: true })
    await lock.start()
    expect(lock.isHolder()).toBe(false)
    expect(acquired).toEqual([])
    expect(w.clients[0].ended).toBe(true)
    await lock.stop()
  })

  it('stop ends the client and the timers', async () => {
    const { w, lock } = setup()
    await lock.start()
    await lock.stop()
    expect(lock.isHolder()).toBe(false)
    expect(w.clients[0].ended).toBe(true)
    const n = w.sql.length
    await jest.advanceTimersByTimeAsync(HEARTBEAT_MS * 3)
    expect(w.sql).toHaveLength(n)
  })

  it('holder() reads the holder row', async () => {
    const { lock } = setup({ lockFree: false })
    await lock.start()
    expect(await lock.holder()).toEqual({
      hostPid: 'h:1',
      backendPid: 42,
      heartbeatAt: new Date(0),
    })
    await lock.stop()
  })

  describe('takeOver', () => {
    it('a live holder: the statement terminates nothing and the lock is not tried', async () => {
      const { w, lock } = setup({ lockFree: false, takeoverRow: { pid: 42, terminated: false } })
      await lock.start()
      const tries = w.sql.filter((s) => s.includes('pg_try_advisory_lock')).length
      expect(await lock.takeOver('alice')).toBe('holder-alive')
      expect(w.sql.filter((s) => s.includes('pg_try_advisory_lock'))).toHaveLength(tries)
      expect(lock.isHolder()).toBe(false)
      await lock.stop()
    })

    it('a stale holder: terminated, and the taker is the holder when the call returns', async () => {
      const { lock, acquired } = setup({
        lockFree: false,
        takeoverRow: { pid: 42, terminated: true },
      })
      await lock.start()
      expect(await lock.takeOver('alice')).toBe('taken')
      expect(lock.isHolder()).toBe(true)
      expect(acquired).toEqual([true])
      await lock.stop()
    })

    it('the terminate gate lives in the statement: stored pid = lock pid, heartbeat older than 60 s, never itself', async () => {
      const { w, lock } = setup({ lockFree: false, takeoverRow: { pid: 42, terminated: false } })
      await lock.start()
      await lock.takeOver('alice')
      const sql = w.sql.find((s) => s.includes('pg_terminate_backend')) ?? ''
      expect(sql).toMatch(/s\.instance_backend_pid = l\.pid/)
      expect(sql).toMatch(/s\.instance_heartbeat_at < now\(\) - make_interval\(secs => \$2\)/)
      expect(sql).toMatch(/l\.pid <> pg_backend_pid\(\)/)
      expect(sql).toMatch(/l\.locktype = 'advisory'/)
      await lock.stop()
    })

    it('nobody holds the key: the lock is simply taken', async () => {
      const { w, lock } = setup({ lockFree: false })
      await lock.start()
      w.lockFree = true
      expect(await lock.takeOver('alice')).toBe('taken')
      await lock.stop()
    })

    it('a refused terminate is the call error', async () => {
      const { lock } = setup({
        lockFree: false,
        terminateError: 'permission denied to terminate process',
      })
      await lock.start()
      expect(await lock.takeOver('alice')).toEqual({
        error: 'permission denied to terminate process',
      })
      expect(lock.isHolder()).toBe(false)
      await lock.stop()
    })

    it('the holder itself gets taken without any statement', async () => {
      const { w, lock } = setup()
      await lock.start()
      expect(await lock.takeOver('alice')).toBe('taken')
      expect(w.sql.some((s) => s.includes('pg_terminate_backend'))).toBe(false)
      await lock.stop()
    })
  })
})
