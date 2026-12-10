import { parseMasterKey } from '../core/crypto/aes-gcm'
import { pgTestHarness } from '../core/testing/pg-test-harness'
import { EncryptedConnectorCredentialStore } from './encrypted-connector-credential-store'

const db = pgTestHarness({ schema: 'connector_credential_store_spec' })
const KEY = parseMasterKey('c'.repeat(64))
const T1 = '2026-10-21T10:00:00.123Z'
const T2 = '2026-10-21T10:05:00.456Z'
const manual = (apiKey: string) => ({ kind: 'manual' as const, apiKey, apiSecret: '' })

// Ruling R9: the refresh path's write is a compare-and-set on updated_at that never inserts. Run
// against Postgres because the compared value is the timestamptz `status()` read back.
describe('EncryptedConnectorCredentialStore.replaceIfUnchanged', () => {
  let store: EncryptedConnectorCredentialStore

  beforeAll(async () => {
    await db.setup()
    if (!db.ok) return
    store = new EncryptedConnectorCredentialStore(db.pool, KEY)
    await store.onApplicationBootstrap()
  })
  afterAll(() => db.teardown())

  it('replaces the row when updated_at is still the value read', async () => {
    if (!db.ok) return
    await store.provide('wang', 'gitlab', manual('old'), T1)
    const read = await store.status('wang', 'gitlab')
    expect(
      await store.replaceIfUnchanged('wang', 'gitlab', manual('new'), read.updatedAt!, T2),
    ).toBe(true)
    expect(await store.resolve('wang', 'gitlab')).toMatchObject({ apiKey: 'new' })
    expect(new Date((await store.status('wang', 'gitlab')).updatedAt!).toISOString()).toBe(T2)
  })

  it('changes nothing when the row was rewritten since it was read', async () => {
    if (!db.ok) return
    await store.provide('li', 'gitlab', manual('first'), T1)
    const read = await store.status('li', 'gitlab')
    await store.provide('li', 'gitlab', manual('reconnected'), T2)
    expect(
      await store.replaceIfUnchanged('li', 'gitlab', manual('late'), read.updatedAt!, T2),
    ).toBe(false)
    expect(await store.resolve('li', 'gitlab')).toMatchObject({ apiKey: 'reconnected' })
  })

  it('read answers the secret and the updated_at a compare-and-set then matches', async () => {
    if (!db.ok) return
    await store.provide('chen', 'gitlab', manual('k'), T1)
    const row = await store.read('chen', 'gitlab')
    expect(row?.secret).toMatchObject({ apiKey: 'k' })
    expect(await store.replaceIfUnchanged('chen', 'gitlab', manual('k2'), row!.updatedAt, T2)).toBe(
      true,
    )
    expect(await store.read('nobody', 'gitlab')).toBeNull()
  })

  it('never inserts: a row deleted since it was read stays deleted', async () => {
    if (!db.ok) return
    await store.provide('zhao', 'erpnext', manual('k'), T1)
    const read = await store.status('zhao', 'erpnext')
    await store.revoke('zhao', 'erpnext')
    expect(
      await store.replaceIfUnchanged('zhao', 'erpnext', manual('late'), read.updatedAt!, T2),
    ).toBe(false)
    expect(await store.status('zhao', 'erpnext')).toEqual({ configured: false })
  })
})
