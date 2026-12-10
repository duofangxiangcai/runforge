import { AAD_VERSION_LEGACY, parseMasterKey } from '../core/crypto/aes-gcm'
import { sealLegacyUnbound } from '../core/testing/legacy-seal'
import { EncryptedCredentialStore } from './encrypted-credential-store'

interface Row {
  auth_ref: string
  owner: string
  kind: string
  ciphertext: Buffer
  iv: Buffer
  auth_tag: Buffer
  aad_version: number
  created_at: string
}

function makeFakePool() {
  const table: Row[] = []
  return {
    table,
    async query(sql: string, params: unknown[] = []) {
      const s = sql.trim().toLowerCase()
      if (s.startsWith('create table') || s.startsWith('alter table')) {
        return { rows: [], rowCount: 0 }
      }
      if (s.startsWith('insert into terminal_credential')) {
        const [auth_ref, owner, kind, ciphertext, iv, auth_tag, aad_version, created_at] =
          params as never[]
        const i = table.findIndex((r) => r.auth_ref === auth_ref)
        // Mirrors the real SQL's `where terminal_credential.owner = excluded.owner` guard on the DO
        // UPDATE: a conflict against a row owned by someone else updates nothing, same as Postgres.
        if (i >= 0 && table[i].owner !== owner) {
          return { rows: [], rowCount: 0 }
        }
        const row = { auth_ref, owner, kind, ciphertext, iv, auth_tag, aad_version, created_at }
        if (i >= 0) table[i] = row
        else table.push(row)
        return { rows: [], rowCount: 1 }
      }
      if (s.startsWith('select')) {
        const [auth_ref] = params as string[]
        const r = table.find((x) => x.auth_ref === auth_ref)
        return { rows: r ? [r] : [], rowCount: r ? 1 : 0 }
      }
      throw new Error(`unexpected query: ${sql}`)
    },
  }
}

const KEY = parseMasterKey('c'.repeat(64))
const NOW = '2026-06-09T00:00:00.000Z'

describe('EncryptedCredentialStore', () => {
  it('stores ciphertext (not plaintext) and resolves the original secret', async () => {
    const pool = makeFakePool()
    const store = new EncryptedCredentialStore(pool as never, KEY)
    await store.onApplicationBootstrap()

    await store.provide('ssh-build01', 'wang', { kind: 'password', value: 'hunter2' }, NOW)
    expect(pool.table[0].ciphertext.toString('utf8')).not.toContain('hunter2')
    expect(pool.table[0].kind).toBe('password')

    expect(await store.resolve('ssh-build01', 'wang')).toEqual({
      kind: 'password',
      value: 'hunter2',
    })
  })

  it('fails closed on an unknown authRef', async () => {
    const pool = makeFakePool()
    const store = new EncryptedCredentialStore(pool as never, KEY)
    await expect(store.resolve('nope', 'wang')).rejects.toThrow(/no credential/i)
  })

  // Same as the in-memory binding: the port carries no unscoped existence probe, so this one does
  // not either. Its `count(*)` answered "does this credential exist" for any owner to any caller.
  it('offers no unscoped existence probe', () => {
    const store = new EncryptedCredentialStore(makeFakePool() as never, KEY)
    expect((store as unknown as Record<string, unknown>).has).toBeUndefined()
  })

  it('fails to resolve if the stored ciphertext is tampered', async () => {
    const pool = makeFakePool()
    const store = new EncryptedCredentialStore(pool as never, KEY)
    await store.provide('ssh-x', 'wang', { kind: 'key', value: 'PEM' }, NOW)
    pool.table[0].ciphertext[0] ^= 0xff
    await expect(store.resolve('ssh-x', 'wang')).rejects.toThrow()
  })

  it('returns undefined — never the secret — when the caller is not the owner', async () => {
    const pool = makeFakePool()
    const store = new EncryptedCredentialStore(pool as never, KEY)
    await store.provide('ssh-build01', 'wang', { kind: 'password', value: 'hunter2' }, NOW)
    expect(await store.resolve('ssh-build01', 'mallory')).toBeUndefined()
  })

  // The ownership check in `resolve` is an APPLICATION-level guard. It cannot help against an actor
  // who can WRITE the table: copying the victim's sealed triple into a row whose `owner` column
  // names the attacker passes that check. Binding the blob to (owner, authRef) as AAD is what makes
  // the copy fail — the tag no longer verifies against the row it was moved into.
  it('fails to open a sealed triple copied out of another owner row', async () => {
    const pool = makeFakePool()
    const store = new EncryptedCredentialStore(pool as never, KEY)
    await store.onApplicationBootstrap()
    await store.provide('ssh-victim', 'wang', { kind: 'password', value: 'hunter2' }, NOW)
    await store.provide('ssh-attacker', 'mallory', { kind: 'password', value: 'own' }, NOW)

    const victim = pool.table.find((r) => r.auth_ref === 'ssh-victim')!
    const attacker = pool.table.find((r) => r.auth_ref === 'ssh-attacker')!
    attacker.ciphertext = victim.ciphertext
    attacker.iv = victim.iv
    attacker.auth_tag = victim.auth_tag

    await expect(store.resolve('ssh-attacker', 'mallory')).rejects.toThrow()
  })

  it('still resolves a row sealed before AAD binding existed (aad_version 0)', async () => {
    const pool = makeFakePool()
    const store = new EncryptedCredentialStore(pool as never, KEY)
    await store.onApplicationBootstrap()
    const legacy = sealLegacyUnbound('hunter2', KEY)
    pool.table.push({
      auth_ref: 'ssh-old',
      owner: 'wang',
      kind: 'password',
      ciphertext: legacy.ciphertext,
      iv: legacy.iv,
      auth_tag: legacy.authTag,
      aad_version: AAD_VERSION_LEGACY,
      created_at: NOW,
    })
    expect(await store.resolve('ssh-old', 'wang')).toEqual({ kind: 'password', value: 'hunter2' })
  })

  it('records the bound schema version on every new write', async () => {
    const pool = makeFakePool()
    const store = new EncryptedCredentialStore(pool as never, KEY)
    await store.onApplicationBootstrap()
    await store.provide('ssh-new', 'wang', { kind: 'password', value: 'hunter2' }, NOW)
    expect(pool.table[0].aad_version).toBe(1)
  })

  it('refuses to re-store an authRef under a different owner, leaving the original secret intact', async () => {
    const pool = makeFakePool()
    const store = new EncryptedCredentialStore(pool as never, KEY)
    await store.provide('ssh-build01', 'wang', { kind: 'password', value: 'hunter2' }, NOW)
    await expect(
      store.provide('ssh-build01', 'mallory', { kind: 'password', value: 'evil' }, NOW),
    ).rejects.toThrow(/owned by another/i)
    expect(await store.resolve('ssh-build01', 'wang')).toEqual({
      kind: 'password',
      value: 'hunter2',
    })
  })
})

// A deployment with no TERMINAL_SECRET_KEY is a real state, not a misconfiguration: the platform
// has no settled path for a Secret to reach the namespace yet, and this feature is not what the
// first release is for. It used to be a BOOT failure — `config.getOrThrow` ran while the module was
// being constructed, so the whole API refused to start over a feature nobody had switched on, and
// the only symptom was a CrashLoop naming an environment variable. The feature now switches itself
// off instead, and every path that would need the key says which variable would enable it.
describe('EncryptedCredentialStore with no master key configured', () => {
  it('starts up and still creates its table, so enabling it later needs no migration', async () => {
    const store = new EncryptedCredentialStore(makeFakePool() as never, null)
    await expect(store.onApplicationBootstrap()).resolves.toBeUndefined()
  })

  it('refuses to store a credential rather than degrading to plaintext', async () => {
    const pool = makeFakePool()
    const store = new EncryptedCredentialStore(pool as never, null)
    await expect(
      store.provide('ssh-build01', 'wang', { kind: 'password', value: 'hunter2' }, NOW),
    ).rejects.toThrow(/TERMINAL_SECRET_KEY/)
    // The row must not exist at all. "Disabled" degrading into "stored unencrypted" is the one
    // outcome worse than either.
    expect(pool.table).toHaveLength(0)
  })

  it('refuses to resolve, naming the variable that would enable it', async () => {
    const store = new EncryptedCredentialStore(makeFakePool() as never, null)
    await expect(store.resolve('ssh-build01', 'wang')).rejects.toThrow(/TERMINAL_SECRET_KEY/)
  })
})
