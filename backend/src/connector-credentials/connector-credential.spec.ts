import {
  InMemoryConnectorCredentialStore,
  MACHINE_OWNER,
  confluenceAuthHeader,
  connectorSecretFrom,
  erpnextAuthHeader,
  isMachineOwner,
} from './connector-credential'

const NOW = '2026-06-10T00:00:00.000Z'

describe('erpnextAuthHeader', () => {
  it('builds the Frappe token scheme api_key:api_secret', () => {
    expect(erpnextAuthHeader({ apiKey: 'KEY', apiSecret: 'SECRET' })).toBe('token KEY:SECRET')
  })
})

describe('confluenceAuthHeader', () => {
  it('builds a bearer header from the token', () => {
    expect(confluenceAuthHeader('tok-123')).toBe('Bearer tok-123')
  })
})

describe('MACHINE_OWNER', () => {
  // The store is keyed (owner, connectorId) and `owner` has been a person since it was written.
  // WP-40.1's forge acts as a machine, not as whoever happened to trigger the run, so it needs an
  // owner of its own — in a namespace no username can occupy. A GitLab username cannot contain a
  // colon, so the prefix is the whole collision mechanism rather than a convention.
  it('is namespaced so no username can collide with it', () => {
    expect(MACHINE_OWNER.startsWith('machine:')).toBe(true)
    expect(MACHINE_OWNER).toContain(':')
    expect(isMachineOwner(MACHINE_OWNER)).toBe(true)
  })

  it('does not treat a person as a machine', () => {
    expect(isMachineOwner('lorin')).toBe(false)
    expect(isMachineOwner('lluo')).toBe(false)
    expect(isMachineOwner('')).toBe(false)
  })

  // Case-sensitively, so a lookalike spelling is not silently admitted to the machine's credential.
  it('does not accept a lookalike prefix', () => {
    expect(isMachineOwner('Machine:harness')).toBe(false)
    expect(isMachineOwner('machines:harness')).toBe(false)
    expect(isMachineOwner('not-machine:harness')).toBe(false)
  })

  // The point of the namespace: a person and the machine cannot reach each other's secret, and the
  // store needs no new code to guarantee it — the existing (owner, connectorId) keying does.
  it('keeps a machine credential out of every person key', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide(
      MACHINE_OWNER,
      'gitlab',
      {
        kind: 'manual',
        apiKey: 'glpat-machine',
        apiSecret: '',
      },
      NOW,
    )
    expect(await store.status('lorin', 'gitlab')).toEqual({ configured: false })
    expect(await store.resolve(MACHINE_OWNER, 'gitlab')).toEqual({
      kind: 'manual',
      apiKey: 'glpat-machine',
      apiSecret: '',
    })
  })
})

describe('InMemoryConnectorCredentialStore', () => {
  it('round-trips a secret and reports status without the secret', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('wang', 'erpnext', { kind: 'manual', apiKey: 'k', apiSecret: 's' }, NOW)
    expect(await store.resolve('wang', 'erpnext')).toEqual({
      kind: 'manual',
      apiKey: 'k',
      apiSecret: 's',
    })
    expect(await store.status('wang', 'erpnext')).toEqual({ configured: true, updatedAt: NOW })
  })

  // Ruling E12: one read answers secret and updatedAt together, so they cannot disagree.
  it('read answers the secret with its updatedAt in one call, or null', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('wang', 'erpnext', { kind: 'manual', apiKey: 'k', apiSecret: 's' }, NOW)
    expect(await store.read('wang', 'erpnext')).toEqual({
      secret: { kind: 'manual', apiKey: 'k', apiSecret: 's' },
      updatedAt: NOW,
    })
    expect(await store.read('becker', 'erpnext')).toBeNull()
  })

  it('keeps the origin a secret was issued for, for both kinds', async () => {
    const store = new InMemoryConnectorCredentialStore()
    const origin = 'https://gitlab.example'
    await store.provide(
      'wang',
      'gitlab',
      { kind: 'manual', apiKey: 'k', apiSecret: '', origin },
      NOW,
    )
    expect(await store.resolve('wang', 'gitlab')).toMatchObject({ origin })
    expect(connectorSecretFrom({ kind: 'oauth', accessToken: 'a', origin })).toMatchObject({
      origin,
    })
    expect(connectorSecretFrom({ kind: 'manual', apiKey: 'k', origin: '' })).not.toHaveProperty(
      'origin',
    )
  })

  it('isolates by owner', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('wang', 'erpnext', { kind: 'manual', apiKey: 'k', apiSecret: 's' }, NOW)
    expect(await store.status('becker', 'erpnext')).toEqual({ configured: false })
  })

  it('revokes idempotently', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('wang', 'erpnext', { kind: 'manual', apiKey: 'k', apiSecret: 's' }, NOW)
    await store.revoke('wang', 'erpnext')
    await store.revoke('wang', 'erpnext') // no throw
    expect(await store.status('wang', 'erpnext')).toEqual({ configured: false })
  })
})

describe('InMemoryConnectorCredentialStore.replaceIfUnchanged', () => {
  const manual = (apiKey: string) => ({ kind: 'manual' as const, apiKey, apiSecret: '' })

  it('replaces only while updatedAt is the value read, and never inserts', async () => {
    const store = new InMemoryConnectorCredentialStore()
    await store.provide('wang', 'gitlab', manual('old'), NOW)
    expect(await store.replaceIfUnchanged('wang', 'gitlab', manual('new'), NOW, 'T2')).toBe(true)
    expect(await store.resolve('wang', 'gitlab')).toMatchObject({ apiKey: 'new' })
    expect(await store.replaceIfUnchanged('wang', 'gitlab', manual('late'), NOW, 'T3')).toBe(false)
    expect(await store.resolve('wang', 'gitlab')).toMatchObject({ apiKey: 'new' })
    expect(await store.replaceIfUnchanged('li', 'gitlab', manual('x'), NOW, 'T3')).toBe(false)
    expect(await store.status('li', 'gitlab')).toEqual({ configured: false })
  })
})
