import { Logger } from '@nestjs/common'
import { AuditStore } from '../audit/audit.store'
import { parseMasterKey } from '../crypto/aes-gcm'
import { RegistryService } from '../registry/registry.service'
import { SecretStore } from '../secrets/secret-store'
import { AiProviderCredentialStore } from './ai-provider-credential.store'
import { InMemoryAiProviderRepository } from './ai-provider.repository'
import { AiProviderService } from './ai-provider.service'
import type { AiProvider } from './ai-provider.types'

const KEY = parseMasterKey('a'.repeat(64), 'CONNECTOR_SECRET_KEY')
const OTHER_KEY = parseMasterKey('b'.repeat(64), 'CONNECTOR_SECRET_KEY')
const SECRET = 'sk-very-secret-value'

// Minimal fake of the pg.Pool surface the store uses, keyed by provider_id. `rows` survives a
// "restart" because the test hands the same fake to a fresh store/service.
function fakePool() {
  const rows = new Map<string, Record<string, unknown>>()
  return {
    rows,
    query: jest.fn(async (sql: string, params: unknown[] = []) => {
      if (/^\s*create table/i.test(sql)) return { rows: [] }
      if (/^\s*insert/i.test(sql)) {
        const [provider_id, auth_ref, auth_kind, ciphertext, iv, auth_tag] = params
        rows.set(String(provider_id), {
          provider_id,
          auth_ref,
          auth_kind,
          ciphertext,
          iv,
          auth_tag,
        })
        return { rows: [] }
      }
      if (/^\s*select/i.test(sql)) return { rows: [...rows.values()] }
      if (/^\s*delete/i.test(sql)) {
        rows.delete(String(params[0]))
        return { rows: [] }
      }
      return { rows: [] }
    }),
  }
}

function provider(id: string): AiProvider {
  return {
    id,
    displayName: id,
    providerType: 'openai-compatible',
    baseUrl: 'http://llm.local/v1',
    location: 'local',
    status: 'enabled',
    builtin: false,
    authRef: `aiprovider/${id}`,
    authKind: 'bearer',
    defaultModelId: 'm',
    models: [{ modelId: 'm', displayName: 'M', enabled: true }],
    tags: [],
    updatedAt: 'x',
    updatedBy: 'x',
  }
}

// One "process": a service on top of the shared repo + pool, with its own empty SecretStore.
function boot(
  repo: InMemoryAiProviderRepository,
  pool: ReturnType<typeof fakePool>,
  key: Buffer | null,
) {
  const secrets = new SecretStore()
  const store = new AiProviderCredentialStore(pool as never, key)
  const svc = new AiProviderService(
    repo,
    secrets,
    new RegistryService(),
    new AuditStore(),
    () => '2026-06-10T00:00:00Z',
    store,
  )
  return { secrets, store, svc }
}

describe('AiProviderCredentialStore + rehydrate', () => {
  let warn: jest.SpyInstance
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
  })
  afterEach(() => warn.mockRestore())

  it('seals at rest and a restart restores the credential', async () => {
    const repo = new InMemoryAiProviderRepository()
    const pool = fakePool()
    const first = boot(repo, pool, KEY)
    await first.svc.save(provider('a'), { credential: SECRET }, 'admin')

    expect((pool.rows.get('a')!.ciphertext as Buffer).toString('utf8')).not.toContain(SECRET)

    const second = boot(repo, pool, KEY) // fresh SecretStore, same database
    expect(second.secrets.has('aiprovider/a')).toBe(false)
    await second.svc.onApplicationBootstrap()
    expect(second.secrets.resolve('aiprovider/a').value).toBe(SECRET)
    expect((await second.svc.get('a'))!.credentialSet).toBe(true)
    expect(warn).not.toHaveBeenCalled()
  })

  it('a missing key boots with a WARN naming the variable and authRef, and the credential stays unset', async () => {
    const repo = new InMemoryAiProviderRepository()
    const pool = fakePool()
    await boot(repo, pool, KEY).svc.save(provider('a'), { credential: SECRET }, 'admin')

    const { secrets, svc } = boot(repo, pool, null)
    await expect(svc.onApplicationBootstrap()).resolves.toBeUndefined()

    const logged = warn.mock.calls.map((c) => String(c[0])).join('\n')
    expect(logged).toContain('CONNECTOR_SECRET_KEY')
    expect(logged).toContain('aiprovider/a')
    expect(logged).not.toContain(SECRET)
    expect((await svc.get('a'))!.credentialSet).toBe(false)
    expect(secrets.has('aiprovider/a')).toBe(false)
  })

  it('one undecryptable row does not block the others', async () => {
    const repo = new InMemoryAiProviderRepository()
    const pool = fakePool()
    const first = boot(repo, pool, KEY)
    await first.svc.save(provider('good'), { credential: 'good-secret' }, 'admin')
    await first.svc.save(provider('bad'), { credential: 'bad-secret' }, 'admin')
    // Corrupt one row's tag, as a wrong key or tampering would.
    ;(pool.rows.get('bad')!.auth_tag as Buffer)[0] ^= 0xff

    const second = boot(repo, pool, KEY)
    await second.svc.onApplicationBootstrap()

    expect(second.secrets.resolve('aiprovider/good').value).toBe('good-secret')
    expect(second.secrets.has('aiprovider/bad')).toBe(false)
    const logged = warn.mock.calls.map((c) => String(c[0])).join('\n')
    expect(logged).toContain('aiprovider/bad')
    expect(logged).not.toContain('bad-secret')
  })

  it('a row sealed under another key is reported, not thrown', async () => {
    const repo = new InMemoryAiProviderRepository()
    const pool = fakePool()
    await boot(repo, pool, OTHER_KEY).svc.save(provider('a'), { credential: SECRET }, 'admin')
    const { svc, secrets } = boot(repo, pool, KEY)
    await svc.onApplicationBootstrap()
    expect(secrets.has('aiprovider/a')).toBe(false)
    expect(warn).toHaveBeenCalled()
  })

  it('ciphertext is not portable across rows (providerId / authRef) or tables', async () => {
    const pool = fakePool()
    const store = new AiProviderCredentialStore(pool as never, KEY)
    await store.save('a', 'aiprovider/a', { kind: 'bearer', value: SECRET })
    const row = pool.rows.get('a')!

    // Copied into another provider's row.
    pool.rows.set('b', { ...row, provider_id: 'b', auth_ref: 'aiprovider/b' })
    // Same provider row, authRef swapped.
    pool.rows.set('c', { ...row, provider_id: 'c', auth_ref: 'aiprovider/a' })
    const { restored, unrestored } = await store.loadAll()
    expect(restored.map((r) => r.providerId)).toEqual(['a'])
    expect(unrestored.map((u) => u.providerId).sort()).toEqual(['b', 'c'])

    // A blob sealed under the connector scope does not open as a provider credential either.
    const { seal, credentialAad, AAD_SCOPE_CONNECTOR } = await import('../crypto/aes-gcm')
    const s = seal(
      SECRET,
      KEY,
      credentialAad(AAD_SCOPE_CONNECTOR, ['ai_provider_credential', 'd', 'aiprovider/d']),
    )
    pool.rows.set('d', {
      provider_id: 'd',
      auth_ref: 'aiprovider/d',
      auth_kind: 'bearer',
      ciphertext: s.ciphertext,
      iv: s.iv,
      auth_tag: s.authTag,
    })
    expect((await store.loadAll()).unrestored.map((u) => u.providerId)).toContain('d')
  })

  it('refuses to save (503) without a key, and keeps nothing in memory', async () => {
    const repo = new InMemoryAiProviderRepository()
    const { svc, secrets } = boot(repo, fakePool(), null)
    await expect(svc.save(provider('a'), { credential: SECRET }, 'admin')).rejects.toThrow(
      /CONNECTOR_SECRET_KEY/,
    )
    expect(secrets.has('aiprovider/a')).toBe(false)
    expect(await repo.get('a')).toBeUndefined()
  })

  it('delete removes the persisted row', async () => {
    const repo = new InMemoryAiProviderRepository()
    const pool = fakePool()
    const { svc } = boot(repo, pool, KEY)
    await svc.save(provider('a'), { credential: SECRET }, 'admin')
    await svc.delete('a', 'admin')
    expect(pool.rows.size).toBe(0)
  })
})
