import { pgTestHarness } from '../../core/testing/pg-test-harness'
import { CLIENT_STATE_OWNER, PgOAuthStateStore } from './oauth-state.store'

const db = pgTestHarness({ schema: 'connector_oauth_state_spec' })
const T1 = '2026-10-21T10:00:00.123Z'
const T2 = '2026-10-21T10:05:00.456Z'

// E2: Disconnects and outcomes survive a restart, so the table is the state, not a cache of it.
describe('PgOAuthStateStore', () => {
  let store: PgOAuthStateStore

  beforeAll(async () => {
    await db.setup()
    if (!db.ok) return
    store = new PgOAuthStateStore(db.pool)
    await store.onApplicationBootstrap()
    // Idempotent: a second boot finds the table and changes nothing.
    await store.onApplicationBootstrap()
  })
  afterAll(() => db.teardown())

  it('answers nothing recorded for a person it never saw', async () => {
    if (!db.ok) return
    expect(await store.get('nobody', 'gitlab')).toEqual({ disconnected: false })
  })

  it('round-trips an outcome with its time, and a later one replaces it', async () => {
    if (!db.ok) return
    await store.recordOutcome('wang', 'gitlab', {
      at: T1,
      result: 'skipped',
      reason: 'identity-mismatch',
      otherAccount: 'li@de.example.com',
    })
    expect(await store.get('wang', 'gitlab')).toEqual({
      disconnected: false,
      outcome: {
        at: T1,
        result: 'skipped',
        reason: 'identity-mismatch',
        otherAccount: 'li@de.example.com',
      },
    })
    await store.recordOutcome('wang', 'gitlab', { at: T2, result: 'connected' })
    expect((await store.get('wang', 'gitlab')).outcome).toEqual({ at: T2, result: 'connected' })
  })

  it('keeps a Disconnect beside the outcome until it is cleared', async () => {
    if (!db.ok) return
    await store.recordOutcome('li', 'erpnext', { at: T1, result: 'connected' })
    await store.setDisconnected('li', 'erpnext', T2)
    expect(await store.get('li', 'erpnext')).toEqual({
      disconnected: true,
      outcome: { at: T1, result: 'connected' },
    })
    await store.setDisconnected('li', 'erpnext', null)
    expect((await store.get('li', 'erpnext')).disconnected).toBe(false)
    expect(await store.get('li', 'gitlab')).toEqual({ disconnected: false })
  })

  // N5: the rejected-client flag lives beside the persons' rows under an owner no login can have.
  it('keeps a rejected client under the sentinel owner until it is cleared', async () => {
    if (!db.ok) return
    expect(CLIENT_STATE_OWNER).toContain(':')
    expect(await store.clientRejection('gitlab')).toBeNull()
    await store.recordOutcome('wang', 'erpnext', { at: T1, result: 'connected' })
    await store.setClientRejection('erpnext', 'fp-1')
    await store.setClientRejection('erpnext', 'fp-2')
    expect(await store.clientRejection('erpnext')).toBe('fp-2')
    expect(await store.clientRejection('gitlab')).toBeNull()
    const { rows } = await db.pool.query<{ owner: string }>(
      `select owner from connector_oauth_state where connector_id = 'erpnext'`,
    )
    expect(rows.map((r) => r.owner).sort()).toEqual([CLIENT_STATE_OWNER, 'li', 'wang'].sort())
    await store.setClientRejection('erpnext', null)
    expect(await store.clientRejection('erpnext')).toBeNull()
    expect((await store.get('wang', 'erpnext')).outcome).toEqual({ at: T1, result: 'connected' })
  })
})
