import {
  AAD_SCOPE_CONNECTOR,
  AAD_VERSION_LEGACY,
  credentialAad,
  parseMasterKey,
  seal,
} from '../core/crypto/aes-gcm'
import { sealLegacyUnbound } from '../core/testing/legacy-seal'
import { EncryptedConnectorCredentialStore } from './encrypted-connector-credential-store'

const KEY = parseMasterKey('a'.repeat(64))
const NOW = '2026-06-10T00:00:00.000Z'

// Minimal in-memory fake of the bits of pg.Pool the store uses: a single-row upsert/select/delete
// keyed by (owner, connector_id). Captures the stored row so we can assert it holds ciphertext.
function fakePool() {
  const rows = new Map<string, Record<string, unknown>>()
  const key = (o: unknown, c: unknown) => `${String(o)}::${String(c)}`
  return {
    rows,
    query: jest.fn(async (sql: string, params: unknown[] = []) => {
      if (/^create table/i.test(sql) || /^alter table/i.test(sql)) return { rows: [] }
      if (/^insert/i.test(sql)) {
        const [owner, connectorId, ciphertext, iv, auth_tag, aad_version, created_at, updated_at] =
          params
        rows.set(key(owner, connectorId), {
          owner,
          connector_id: connectorId,
          ciphertext,
          iv,
          auth_tag,
          aad_version,
          created_at,
          updated_at,
        })
        return { rows: [] }
      }
      if (/^select/i.test(sql)) {
        const [owner, connectorId] = params
        const row = rows.get(key(owner, connectorId))
        return { rows: row ? [row] : [] }
      }
      if (/^delete/i.test(sql)) {
        const [owner, connectorId] = params
        rows.delete(key(owner, connectorId))
        return { rows: [] }
      }
      return { rows: [] }
    }),
  }
}

function makeStore() {
  const pool = fakePool()
  const store = new EncryptedConnectorCredentialStore(pool as never, KEY)
  return { store, pool }
}

describe('EncryptedConnectorCredentialStore', () => {
  it('seals on provide (ciphertext, not plaintext) and opens on resolve', async () => {
    const { store, pool } = makeStore()
    await store.provide(
      'wang',
      'erpnext',
      { kind: 'manual', apiKey: 'KEY', apiSecret: 'SECRET' },
      NOW,
    )

    const stored = pool.rows.get('wang::erpnext')!
    const blob = (stored.ciphertext as Buffer).toString('utf8')
    expect(blob).not.toContain('KEY')
    expect(blob).not.toContain('SECRET')

    expect(await store.resolve('wang', 'erpnext')).toEqual({
      kind: 'manual',
      apiKey: 'KEY',
      apiSecret: 'SECRET',
    })
  })

  it('round-trips an OAuth grant, sealed like a manual token', async () => {
    const { store, pool } = makeStore()
    const grant = {
      kind: 'oauth' as const,
      accessToken: 'access-token-sealed-0123456789',
      refreshToken: 'refresh-token-sealed-0123456789',
      expiresAt: '2026-06-10T02:00:00.000Z',
      accountEmail: 'wang@example.com',
      accountId: '42',
    }
    await store.provide('wang', 'gitlab', grant, NOW)
    // Long literals: a two-letter one can turn up in random ciphertext by chance.
    const blob = (pool.rows.get('wang::gitlab')!.ciphertext as Buffer).toString('utf8')
    expect(blob).not.toContain(grant.accessToken)
    expect(blob).not.toContain(grant.refreshToken)
    expect(await store.resolve('wang', 'gitlab')).toEqual(grant)
    await store.provide('wang', 'gitlab', { ...grant, needsReconnect: true }, NOW)
    expect(await store.resolve('wang', 'gitlab')).toEqual({ ...grant, needsReconnect: true })
  })

  // Every row written before credentials were tagged holds `{apiKey, apiSecret}` alone.
  it('a legacy row without kind resolves as manual', async () => {
    const { store, pool } = makeStore()
    await store.provide('wang', 'gitlab', { kind: 'manual', apiKey: 'x', apiSecret: '' }, NOW)
    const untagged = seal(
      JSON.stringify({ apiKey: 'glpat-old', apiSecret: '' }),
      KEY,
      credentialAad(AAD_SCOPE_CONNECTOR, ['wang', 'gitlab']),
    )
    Object.assign(pool.rows.get('wang::gitlab')!, {
      ciphertext: untagged.ciphertext,
      iv: untagged.iv,
      auth_tag: untagged.authTag,
    })
    expect(await store.resolve('wang', 'gitlab')).toEqual({
      kind: 'manual',
      apiKey: 'glpat-old',
      apiSecret: '',
    })
  })

  // The same copy-the-blob attack as in the terminal store: an actor with write access to
  // connector_credential moves a victim's sealed triple into their own (owner, connector_id) row.
  // The AAD binds the blob to that pair, so the tag check fails instead of returning the secret.
  it('fails to open a sealed triple copied out of another owner row', async () => {
    const { store, pool } = makeStore()
    await store.onApplicationBootstrap()
    await store.provide(
      'wang',
      'erpnext',
      { kind: 'manual', apiKey: 'KEY', apiSecret: 'SECRET' },
      NOW,
    )
    await store.provide(
      'mallory',
      'erpnext',
      { kind: 'manual', apiKey: 'own', apiSecret: 'own' },
      NOW,
    )

    const victim = pool.rows.get('wang::erpnext')!
    const attacker = pool.rows.get('mallory::erpnext')!
    attacker.ciphertext = victim.ciphertext
    attacker.iv = victim.iv
    attacker.auth_tag = victim.auth_tag

    await expect(store.resolve('mallory', 'erpnext')).rejects.toThrow()
  })

  it('still resolves a row sealed before AAD binding existed (aad_version 0)', async () => {
    const { store, pool } = makeStore()
    await store.onApplicationBootstrap()
    const legacy = sealLegacyUnbound(JSON.stringify({ apiKey: 'KEY', apiSecret: 'SECRET' }), KEY)
    pool.rows.set('wang::erpnext', {
      owner: 'wang',
      connector_id: 'erpnext',
      ciphertext: legacy.ciphertext,
      iv: legacy.iv,
      auth_tag: legacy.authTag,
      aad_version: AAD_VERSION_LEGACY,
      created_at: NOW,
      updated_at: NOW,
    })
    expect(await store.resolve('wang', 'erpnext')).toEqual({
      kind: 'manual',
      apiKey: 'KEY',
      apiSecret: 'SECRET',
    })
  })

  it('records the bound schema version on every new write', async () => {
    const { store, pool } = makeStore()
    await store.onApplicationBootstrap()
    await store.provide('wang', 'erpnext', { kind: 'manual', apiKey: 'k', apiSecret: 's' }, NOW)
    expect(pool.rows.get('wang::erpnext')!.aad_version).toBe(1)
  })

  it('reports status without decrypting', async () => {
    const { store } = makeStore()
    await store.provide('wang', 'erpnext', { kind: 'manual', apiKey: 'k', apiSecret: 's' }, NOW)
    expect(await store.status('wang', 'erpnext')).toEqual({ configured: true, updatedAt: NOW })
    expect(await store.status('becker', 'erpnext')).toEqual({ configured: false })
  })

  it('read opens the secret and answers it with the updatedAt of the same row', async () => {
    const { store, pool } = makeStore()
    await store.provide('wang', 'erpnext', { kind: 'manual', apiKey: 'k', apiSecret: 's' }, NOW)
    const selects = () => pool.query.mock.calls.filter(([sql]) => /^select/i.test(sql)).length
    const before = selects()
    expect(await store.read('wang', 'erpnext')).toEqual({
      secret: { kind: 'manual', apiKey: 'k', apiSecret: 's' },
      updatedAt: NOW,
    })
    expect(selects() - before).toBe(1)
    expect(await store.read('becker', 'erpnext')).toBeNull()
  })

  it('revokes', async () => {
    const { store } = makeStore()
    await store.provide('wang', 'erpnext', { kind: 'manual', apiKey: 'k', apiSecret: 's' }, NOW)
    await store.revoke('wang', 'erpnext')
    expect(await store.status('wang', 'erpnext')).toEqual({ configured: false })
  })
})

// See the note in ../terminal/encrypted-credential-store.spec.ts: an unset CONNECTOR_SECRET_KEY
// used to stop the whole API from booting, because the key was parsed with `config.getOrThrow`
// while the module was constructed. Connector credential custody is now optional, and says so.
describe('EncryptedConnectorCredentialStore with no master key configured', () => {
  const disabled = () => {
    const pool = fakePool()
    return { store: new EncryptedConnectorCredentialStore(pool as never, null), pool }
  }

  it('says it cannot store, so the connect chain sends nobody to a system', () => {
    expect(disabled().store.writable()).toBe(false)
    expect(makeStore().store.writable()).toBe(true)
  })

  it('starts up and still creates its table', async () => {
    const { store } = disabled()
    await expect(store.onApplicationBootstrap()).resolves.toBeUndefined()
  })

  it('refuses to store a credential rather than degrading to plaintext', async () => {
    const { store } = disabled()
    await expect(
      store.provide('wang', 'erpnext', { kind: 'manual', apiKey: 'KEY', apiSecret: 'SECRET' }, NOW),
    ).rejects.toThrow(/CONNECTOR_SECRET_KEY/)
    expect(await store.status('wang', 'erpnext')).toEqual({ configured: false })
  })

  it('refuses to resolve, naming the variable that would enable it', async () => {
    const { store } = disabled()
    await expect(store.resolve('wang', 'erpnext')).rejects.toThrow(/CONNECTOR_SECRET_KEY/)
  })

  it('still reports status and still revokes, neither of which needs the key', async () => {
    const { store } = disabled()
    expect(await store.status('wang', 'erpnext')).toEqual({ configured: false })
    await expect(store.revoke('wang', 'erpnext')).resolves.toBeUndefined()
  })
})
