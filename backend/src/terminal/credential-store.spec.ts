import { InMemoryCredentialStore } from './credential-store'

const NOW = '2026-06-09T00:00:00.000Z'

describe('InMemoryCredentialStore', () => {
  it('provides and resolves a credential by authRef', async () => {
    const store = new InMemoryCredentialStore()
    await store.provide('ssh-build01', 'wang', { kind: 'key', value: 'PRIVATE-KEY' }, NOW)
    expect(await store.resolve('ssh-build01', 'wang')).toEqual({
      kind: 'key',
      value: 'PRIVATE-KEY',
    })
  })

  it('fails closed on an unknown authRef', async () => {
    const store = new InMemoryCredentialStore()
    await expect(store.resolve('nope', 'wang')).rejects.toThrow(/no credential/i)
  })

  it('returns undefined — never the secret — when the caller is not the owner', async () => {
    const store = new InMemoryCredentialStore()
    await store.provide('ssh-build01', 'wang', { kind: 'key', value: 'PRIVATE-KEY' }, NOW)
    expect(await store.resolve('ssh-build01', 'mallory')).toBeUndefined()
  })

  // `resolve` is owner-scoped, so an unscoped `has(authRef)` beside it was the one accessor that
  // still answered a question about any owner's credential to any caller. It had no production
  // caller, so it is gone rather than owner-scoped: an unused method that leaks by construction is
  // the shape the next caller reaches for, precisely because it is the shape on offer.
  it('offers no unscoped existence probe', () => {
    const store = new InMemoryCredentialStore()
    expect((store as unknown as Record<string, unknown>).has).toBeUndefined()
  })

  it('refuses to re-store an authRef under a different owner', async () => {
    const store = new InMemoryCredentialStore()
    await store.provide('ssh-build01', 'wang', { kind: 'key', value: 'PRIVATE-KEY' }, NOW)
    await expect(
      store.provide('ssh-build01', 'mallory', { kind: 'key', value: 'evil' }, NOW),
    ).rejects.toThrow(/owned by another/i)
    expect(await store.resolve('ssh-build01', 'wang')).toEqual({
      kind: 'key',
      value: 'PRIVATE-KEY',
    })
  })
})
