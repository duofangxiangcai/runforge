import { BadRequestException } from '@nestjs/common'
import { AuditStore } from '../audit/audit.store'
import { RegistryService } from '../registry/registry.service'
import { SecretStore } from '../secrets/secret-store'
import type { AiProviderCredentialStore } from './ai-provider-credential.store'
import { AiProviderService } from './ai-provider.service'
import { InMemoryAiProviderRepository } from './ai-provider.repository'
import { BUILTIN_PROVIDER_ID } from './builtin-provider'
import type { AiProvider } from './ai-provider.types'

function provider(over: Partial<AiProvider> = {}): AiProvider {
  return {
    id: 'p',
    displayName: 'P',
    providerType: 'claude',
    location: 'cloud',
    status: 'enabled',
    builtin: false,
    authRef: 'aiprovider/p',
    authKind: 'bearer',
    defaultModelId: 'm',
    models: [{ modelId: 'm', displayName: 'M', enabled: true }],
    tags: [],
    updatedAt: 'x',
    updatedBy: 'x',
    ...over,
  }
}

function build() {
  const repo = new InMemoryAiProviderRepository()
  const secrets = new SecretStore()
  const registry = new RegistryService()
  const audit = new AuditStore()
  const svc = new AiProviderService(repo, secrets, registry, audit, () => '2026-06-10T00:00:00Z')
  return { repo, secrets, registry, audit, svc }
}

describe('AiProviderService', () => {
  it('save stores the token by authRef and upserts one descriptor per enabled model', async () => {
    const { svc, registry, secrets } = build()
    await svc.save(
      provider({
        id: 'anthropic',
        models: [
          { modelId: 'opus', displayName: 'Opus', enabled: true },
          { modelId: 'sonnet', displayName: 'Sonnet', enabled: true },
        ],
        defaultModelId: 'opus',
      }),
      { credential: 'sk-test' },
      'admin',
    )
    expect(secrets.has('aiprovider/anthropic')).toBe(true)
    expect(registry.resolve('anthropic:opus')).toBeTruthy()
    expect(registry.resolve('anthropic:sonnet')).toBeTruthy()
  })

  it('removes descriptors for models that get disabled on a later save', async () => {
    const { svc, registry } = build()
    await svc.save(
      provider({
        id: 'p',
        models: [
          { modelId: 'a', displayName: 'A', enabled: true },
          { modelId: 'b', displayName: 'B', enabled: true },
        ],
        defaultModelId: 'a',
      }),
      {},
      'admin',
    )
    expect(registry.resolve('p:b')).toBeTruthy()
    await svc.save(
      provider({
        id: 'p',
        models: [
          { modelId: 'a', displayName: 'A', enabled: true },
          { modelId: 'b', displayName: 'B', enabled: false },
        ],
        defaultModelId: 'a',
      }),
      {},
      'admin',
    )
    expect(registry.resolve('p:b')).toBeUndefined()
    expect(registry.resolve('p:a')).toBeTruthy()
  })

  it('list never returns the credential value — only credentialSet', async () => {
    const { svc } = build()
    await svc.save(provider({ id: 'p' }), { credential: 'sk-secret' }, 'admin')
    const view = (await svc.list()).find((v) => v.id === 'p')!
    expect(view.credentialSet).toBe(true)
    expect(JSON.stringify(view)).not.toContain('sk-secret')
  })

  it('delete removes rows, descriptors and revokes the credential', async () => {
    const { svc, registry, secrets, repo } = build()
    await svc.save(provider({ id: 'p' }), { credential: 'sk' }, 'admin')
    await svc.delete('p', 'admin')
    expect(await repo.get('p')).toBeUndefined()
    expect(registry.resolve('p:m')).toBeUndefined()
    expect(secrets.has('aiprovider/p')).toBe(false)
  })

  it('seeds and protects the built-in provider (no delete, no disable)', async () => {
    const { svc, registry } = build()
    await svc.onApplicationBootstrap()
    expect((await svc.get(BUILTIN_PROVIDER_ID))?.builtin).toBe(true)
    expect(registry.resolve('builtin-claude:claude-opus-4-8')).toBeTruthy()
    await expect(svc.delete(BUILTIN_PROVIDER_ID, 'admin')).rejects.toThrow(/built-in/i)
    await expect(svc.disable(BUILTIN_PROVIDER_ID, 'admin')).rejects.toThrow(/built-in/i)
  })

  // `builtin` is server-derived. `save` receives the raw request body, so a client-supplied flag
  // mints a provider that `disable` and `delete` both refuse and that `save` force-enables —
  // permanently on and unremovable.
  it('ignores a client-supplied builtin when creating a provider', async () => {
    const { svc } = build()
    await svc.save(provider({ id: 'rogue', builtin: true }), {}, 'admin')
    expect((await svc.get('rogue'))?.builtin).toBe(false)
    // Not merely cosmetic: the flag is what the protections key on.
    await expect(svc.disable('rogue', 'admin')).resolves.toBeTruthy()
  })

  // The later-flip half was never reachable — `existing.builtin` is `false`, not nullish, so `??`
  // never fell through to the client's value on an update. Pinned so a refactor to `||` or to a
  // spread of `input` does not quietly open it.
  it('ignores a client-supplied builtin flipping an existing provider on a later save', async () => {
    const { svc } = build()
    await svc.save(provider({ id: 'p' }), {}, 'admin')
    await svc.save(provider({ id: 'p', builtin: true }), {}, 'admin')
    expect((await svc.get('p'))?.builtin).toBe(false)
    await expect(svc.delete('p', 'admin')).resolves.toBeUndefined()
  })

  // The other direction of the same rule: the flag the bootstrap seeded survives a save that asks
  // to clear it, so dropping the client's value must not drop the server's.
  it('keeps the seeded built-in flag when a save asks to clear it', async () => {
    const { svc } = build()
    await svc.onApplicationBootstrap()
    await svc.save(
      provider({ id: BUILTIN_PROVIDER_ID, builtin: false, status: 'disabled' }),
      {},
      'admin',
    )
    const view = await svc.get(BUILTIN_PROVIDER_ID)
    expect(view?.builtin).toBe(true)
    expect(view?.status).toBe('enabled')
  })

  it('refuses to create a provider whose id is a gateway route segment (400)', async () => {
    const { svc } = build()
    await expect(svc.save(provider({ id: 'routes' }), {}, 'admin')).rejects.toBeInstanceOf(
      BadRequestException,
    )
    expect(await svc.get('routes')).toBeUndefined()
  })

  it('rejects an invalid provider (no default among enabled models)', async () => {
    const { svc } = build()
    await expect(svc.save(provider({ defaultModelId: undefined }), {}, 'admin')).rejects.toThrow(
      /default/i,
    )
  })

  // A save from the page carries only the fields the request names (`clientFields`); the gateway
  // fields it does not carry must not be wiped by the full-row `upsert` behind it.
  it('keeps stored gateway fields a save does not carry', async () => {
    const { svc, repo } = build()
    await repo.upsert(
      provider({
        billing: 'free',
        budgetUsd: 10,
        blockedReason: 'upstream-exhausted',
        blockedAt: '2026-10-28T00:00:00.000Z',
        imported: true,
        authMode: 'cli-login',
      }),
    )
    await svc.save(provider({ displayName: 'Renamed' }), {}, 'admin')
    expect(await repo.get('p')).toMatchObject({
      displayName: 'Renamed',
      billing: 'free',
      budgetUsd: 10,
      blockedReason: 'upstream-exhausted',
      blockedAt: '2026-10-28T00:00:00.000Z',
      imported: true,
      authMode: 'cli-login',
    })
  })

  it('takes a gateway field the save does carry, including an explicit clear', async () => {
    const { svc, repo } = build()
    await repo.upsert(provider({ budgetUsd: 10, warnPct: 80 }))
    await svc.save(provider({ budgetUsd: undefined, warnPct: 90 }), {}, 'admin')
    const saved = await repo.get('p')
    expect(saved?.budgetUsd).toBeUndefined()
    expect(saved?.warnPct).toBe(90)
  })
})

// Ordering: the row and the credential were committed BEFORE `syncDescriptors` ran, and
// `registry.upsert` re-validates every descriptor and throws `DescriptorRejectedError`.
// `validateProvider` checked neither `location` nor `providerType` (it does since finding m4,
// 2026-11-16), and `clientFields` passes both
// through from the request body, so a body with an unknown value for either left a persisted
// provider with a stored (and, with the encrypted store, persisted) credential, no registry entry,
// no audit row and a 500: a committed, unaudited, security-relevant change.
describe('AiProviderService.save is refused before anything is committed', () => {
  it.each([
    ['an unknown location', { location: 'remote' as AiProvider['location'] }],
    ['an unknown providerType', { providerType: 'azure' as AiProvider['providerType'] }],
  ])('refuses %s with a 400 rather than a 500', async (_name, over) => {
    const { svc } = build()
    await expect(
      svc.save(provider({ id: 'bad', ...over }), { credential: 'sk-test' }, 'admin'),
    ).rejects.toMatchObject({ status: 400 })
  })

  it('persists no provider row when the descriptors are refused', async () => {
    const { svc, repo } = build()
    await expect(
      svc.save(
        provider({ id: 'bad', location: 'remote' as AiProvider['location'] }),
        { credential: 'sk-test' },
        'admin',
      ),
    ).rejects.toThrow()
    expect(await repo.get('bad')).toBeUndefined()
  })

  it('stores no credential when the descriptors are refused', async () => {
    const { svc, secrets } = build()
    await expect(
      svc.save(
        provider({ id: 'bad', location: 'remote' as AiProvider['location'] }),
        { credential: 'sk-test' },
        'admin',
      ),
    ).rejects.toThrow()
    expect(secrets.has('aiprovider/bad')).toBe(false)
  })

  it('registers no descriptor when one of the models is refused', async () => {
    const { svc, registry } = build()
    await expect(
      svc.save(
        provider({
          id: 'bad',
          location: 'remote' as AiProvider['location'],
          models: [
            { modelId: 'a', displayName: 'A', enabled: true },
            { modelId: 'b', displayName: 'B', enabled: true },
          ],
          defaultModelId: 'a',
        }),
        { credential: 'sk-test' },
        'admin',
      ),
    ).rejects.toThrow()
    expect(registry.resolve('bad:a')).toBeUndefined()
    expect(registry.resolve('bad:b')).toBeUndefined()
  })

  it('names the descriptor problem in the message, not just "rejected"', async () => {
    const { svc } = build()
    await expect(
      svc.save(
        provider({ id: 'bad', location: 'remote' as AiProvider['location'] }),
        { credential: 'sk-test' },
        'admin',
      ),
    ).rejects.toThrow(/location/)
  })

  // A save that IS valid must be unaffected by the pre-flight: same row, same credential, same
  // descriptors, same one audit row.
  it('leaves a valid save exactly as it was', async () => {
    const { svc, repo, secrets, registry, audit } = build()
    await svc.save(provider({ id: 'good' }), { credential: 'sk-test' }, 'admin')
    expect(await repo.get('good')).toBeTruthy()
    expect(secrets.has('aiprovider/good')).toBe(true)
    expect(registry.resolve('good:m')).toBeTruthy()
    expect(audit.list().filter((r) => r.action === 'ai-provider.save')).toHaveLength(1)
  })

  it('persists no credential to the encrypted store when the descriptors are refused', async () => {
    const repo = new InMemoryAiProviderRepository()
    const saved: string[] = []
    const credentials = {
      save: (_id: string, authRef: string) => {
        saved.push(authRef)
        return Promise.resolve()
      },
    } as unknown as AiProviderCredentialStore
    const svc = new AiProviderService(
      repo,
      new SecretStore(),
      new RegistryService(),
      new AuditStore(),
      () => '2026-06-10T00:00:00Z',
      credentials,
    )
    await expect(
      svc.save(
        provider({ id: 'bad', location: 'remote' as AiProvider['location'] }),
        { credential: 'sk-test' },
        'admin',
      ),
    ).rejects.toMatchObject({ status: 400 })
    expect(saved).toEqual([])
  })

  // The pre-flight mirrors the registry's gate rather than being it. Should the two ever drift, a
  // failure past the commit must still leave the audit row saying who made the change.
  it('audits a failure that gets past the pre-flight', async () => {
    const { svc, registry, audit } = build()
    jest.spyOn(registry, 'upsert').mockImplementation(() => {
      throw new Error('registry refused')
    })
    await expect(svc.save(provider({ id: 'drift' }), {}, 'admin')).rejects.toThrow(
      'registry refused',
    )
    const rows = audit.list().filter((r) => r.action === 'ai-provider.save')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ actor: 'admin', target: 'drift', outcome: 'error' })
  })
})
