import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common'
import type { AuthService } from '../../governance/auth.service'
import { AuditStore } from '../../audit/audit.store'
import { RegistryService } from '../../registry/registry.service'
import { SecretStore } from '../../secrets/secret-store'
import { AiProviderService } from '../ai-provider.service'
import { InMemoryAiProviderRepository } from '../ai-provider.repository'
import type { AiProviderTester } from '../ai-provider.tester'
import type { GatewayService } from '../gateway.service'
import { AiProviderController } from './ai-provider.controller'

// The gateway's provider copy is reloaded after every provider write; these specs only need it to exist.
const gateway = {
  reload: async () => undefined,
  reseedBudgets: async () => undefined,
} as unknown as GatewayService

const auth = {
  authenticate: () => ({ username: 'admin', role: 'Admin', side: 'DE' }),
} as unknown as AuthService

// A real service over in-memory stores, for the cases whose whole point is which exception the
// validator produces. A mock `save` would answer whatever the test told it to.
const freshService = (): AiProviderService =>
  new AiProviderService(
    new InMemoryAiProviderRepository(),
    new SecretStore(),
    new RegistryService(),
    new AuditStore(),
    () => '2026-06-10T00:00:00Z',
  )

describe('AiProviderController', () => {
  it('list returns credentialSet, never the credential value', async () => {
    const service = {
      list: async () => [{ id: 'p', displayName: 'P', credentialSet: true }],
    } as unknown as AiProviderService
    const ctl = new AiProviderController(service, {} as AiProviderTester, auth, gateway)
    const out = await ctl.list('Bearer demo-admin')
    expect(out[0]).toMatchObject({ id: 'p', credentialSet: true })
    expect(JSON.stringify(out)).not.toMatch(/sk-|secret|value/i)
  })

  it('create strips the credential out of the provider config and passes it separately', async () => {
    let savedWith: { provider: unknown; opts: unknown; by: string } | undefined
    const service = {
      get: async () => undefined,
      save: async (provider: unknown, opts: unknown, by: string) => {
        savedWith = { provider, opts, by }
        return { id: 'p', credentialSet: true }
      },
    } as unknown as AiProviderService
    const ctl = new AiProviderController(service, {} as AiProviderTester, auth, gateway)
    await ctl.create(
      { id: 'p', displayName: 'P', credential: 'sk-test' } as never,
      'Bearer demo-admin',
    )
    expect(savedWith?.opts).toEqual({ credential: 'sk-test' })
    expect(JSON.stringify(savedWith?.provider)).not.toContain('sk-test')
    expect(savedWith?.by).toBe('admin')
  })

  it('propagates the 409 when deleting the built-in provider', async () => {
    const service = {
      delete: async () => {
        throw new ConflictException('the built-in provider cannot be deleted')
      },
    } as unknown as AiProviderService
    const ctl = new AiProviderController(service, {} as AiProviderTester, auth, gateway)
    await expect(ctl.remove('builtin-claude', 'Bearer demo-admin')).rejects.toBeInstanceOf(
      ConflictException,
    )
  })

  // No ValidationPipe is installed anywhere in this app, so `@Body()` is whatever `JSON.parse`
  // produced. The controller must therefore pick the client-controlled fields itself rather than
  // spread the body into a cast — a spread hands the service the server-derived ones as well.
  it('create passes only the client-controlled fields to the service', async () => {
    let saved: Record<string, unknown> | undefined
    const service = {
      get: async () => undefined,
      save: async (provider: Record<string, unknown>) => {
        saved = provider
        return { id: 'p', credentialSet: false }
      },
    } as unknown as AiProviderService
    const ctl = new AiProviderController(service, {} as AiProviderTester, auth, gateway)
    await ctl.create(
      {
        id: 'p',
        displayName: 'P',
        providerType: 'claude',
        location: 'cloud',
        status: 'enabled',
        authKind: 'bearer',
        models: [],
        tags: [],
        // Everything below is the server's to set, and is offered by the caller anyway.
        builtin: true,
        authRef: 'anthropic.api-key',
        updatedBy: 'someone-else',
        updatedAt: '1999-01-01T00:00:00Z',
        lastTestStatus: 'ok',
        lastLatencyMs: 1,
      } as never,
      'Bearer demo-admin',
    )
    expect(saved).toMatchObject({ builtin: false, authRef: '', updatedBy: '', updatedAt: '' })
    expect(saved).not.toHaveProperty('lastTestStatus')
    expect(saved).not.toHaveProperty('lastLatencyMs')
  })

  it('update passes only the client-controlled fields, with the path id winning', async () => {
    let saved: Record<string, unknown> | undefined
    const service = {
      get: async () => undefined,
      save: async (provider: Record<string, unknown>) => {
        saved = provider
        return { id: 'p', credentialSet: false }
      },
    } as unknown as AiProviderService
    const ctl = new AiProviderController(service, {} as AiProviderTester, auth, gateway)
    await ctl.update(
      'p',
      { id: 'other', displayName: 'P', builtin: true, authRef: 'anthropic.api-key' } as never,
      'Bearer demo-admin',
    )
    expect(saved).toMatchObject({ id: 'p', builtin: false, authRef: '' })
    expect(saved).not.toHaveProperty('lastTestStatus')
  })

  // A body with no `models` used to reach `validateProvider`, whose `p.models.map(...)` threw a
  // TypeError — a 500 for a malformed request. The validator's own answer is a 400.
  it('answers 400, not a 500, for a body missing the required fields', async () => {
    const service = new AiProviderService(
      new InMemoryAiProviderRepository(),
      new SecretStore(),
      new RegistryService(),
      new AuditStore(),
      () => '2026-06-10T00:00:00Z',
    )
    const ctl = new AiProviderController(service, {} as AiProviderTester, auth, gateway)
    await expect(ctl.create({} as never, 'Bearer demo-admin')).rejects.toBeInstanceOf(
      BadRequestException,
    )
  })

  // The same class as the test above, one level in: `models` is coerced to an array but its
  // ELEMENTS are not checked, so `{"id":"x","displayName":"d","models":[null]}` reached
  // `validateProvider`'s `p.models.map((m) => m.modelId)` and threw a TypeError — a 500 where the
  // validator's own answer is a 400. `create` and `update` both, because a fix landing on one side
  // of a seam is the recurring defect on these two routes.
  it.each([
    [
      'create',
      (ctl: AiProviderController, body: unknown) => ctl.create(body as never, 'Bearer demo-admin'),
    ],
    [
      'update',
      (ctl: AiProviderController, body: unknown) =>
        ctl.update('x', body as never, 'Bearer demo-admin'),
    ],
  ])('%s answers 400, not a 500, for a junk element inside models', async (_name, call) => {
    const ctl = new AiProviderController(freshService(), {} as AiProviderTester, auth, gateway)
    await expect(
      call(ctl, { id: 'x', displayName: 'd', providerType: 'claude', models: [null] }),
    ).rejects.toBeInstanceOf(BadRequestException)
  })

  // Live 2026-11-16 (finding m4): a PUT without `status` reached the `not null` column and came
  // back a 500. The validator names the missing enum, a 400.
  it('update answers 400, not a 500, for a body without status', async () => {
    const ctl = new AiProviderController(freshService(), {} as AiProviderTester, auth, gateway)
    const call = ctl.update(
      'x',
      {
        displayName: 'd',
        providerType: 'claude',
        location: 'cloud',
        authKind: 'bearer',
        models: [],
      } as never,
      'Bearer demo-admin',
    )
    await expect(call).rejects.toBeInstanceOf(BadRequestException)
    await expect(call).rejects.toThrow(/status must be one of enabled, disabled/)
  })

  // `@Body()` is `undefined` for a POST whose Content-Type matches no registered parser — no
  // ValidationPipe stands in front of it, and nothing declares the parameter optional. `clientFields`
  // then read `typeof body.id` off `undefined` and threw a TypeError, so a request with a mistyped
  // header came back a 500 instead of the 400 that says what is missing. `null` is the same case: a
  // body of literal `null` parses to it.
  it.each([
    ['create', undefined],
    ['create', null],
    ['update', undefined],
    ['update', null],
  ])('%s answers 400, not a 500, for an absent body (%j)', async (route, body) => {
    const ctl = new AiProviderController(freshService(), {} as AiProviderTester, auth, gateway)
    const call =
      route === 'create'
        ? ctl.create(body as never, 'Bearer demo-admin')
        : ctl.update('x', body as never, 'Bearer demo-admin')
    await expect(call).rejects.toBeInstanceOf(BadRequestException)
  })

  it('still authenticates before it looks at an absent body', async () => {
    const rejectingAuth = {
      authenticate: () => {
        throw new UnauthorizedException('no bearer')
      },
    } as unknown as AuthService
    const ctl = new AiProviderController(
      freshService(),
      {} as AiProviderTester,
      rejectingAuth,
      gateway,
    )
    await expect(ctl.create(undefined as never, undefined)).rejects.toBeInstanceOf(
      UnauthorizedException,
    )
  })

  // Fix round 1, finding 4. The third save-shaped route had the identical defect the two above just
  // lost: `@Body() body: { credential: string }`, non-optional, dereferenced on the next line. An
  // absent body threw a TypeError and came back a 500.
  //
  // The 400 covers more than the crash. `provide()` stores whatever it is handed, so a body of `{}`
  // used to install `undefined` as the provider's credential and report success — a route named
  // `credential` quietly wiping one. Anything that is not a non-empty string is now refused, which
  // is also how `save` already reads its optional `credential` (`if (opts.credential)`).
  //
  // The stub service SUCCEEDS if it is reached, deliberately. A `freshService()` here would throw
  // `BadRequestException('Unknown AI provider: p')` for a body that got all the way through, so
  // three of these five rows would have passed before the fix for a reason that has nothing to do
  // with it — the same fake-green shape finding 2 was about.
  it.each([
    ['an absent body', undefined],
    ['a null body', null],
    ['a body with no credential', {}],
    ['a non-string credential', { credential: 42 }],
    ['a blank credential', { credential: '' }],
  ])('setCredential answers 400 for %s', async (_name, body) => {
    let reached = false
    const service = {
      setCredential: async () => {
        reached = true
        return { id: 'p', credentialSet: true }
      },
    } as unknown as AiProviderService
    const ctl = new AiProviderController(service, {} as AiProviderTester, auth, gateway)
    await expect(ctl.setCredential('p', body as never, 'Bearer demo-admin')).rejects.toBeInstanceOf(
      BadRequestException,
    )
    expect(reached).toBe(false)
  })

  it('setCredential still passes a real credential through, and never returns it', async () => {
    let got: string | undefined
    const service = {
      setCredential: async (_id: string, token: string) => {
        got = token
        return { id: 'p', credentialSet: true }
      },
    } as unknown as AiProviderService
    const ctl = new AiProviderController(service, {} as AiProviderTester, auth, gateway)
    const out = await ctl.setCredential('p', { credential: 'sk-test' }, 'Bearer demo-admin')
    expect(got).toBe('sk-test')
    expect(JSON.stringify(out)).not.toContain('sk-test')
  })

  it('setCredential authenticates before it looks at the body', async () => {
    const rejectingAuth = {
      authenticate: () => {
        throw new UnauthorizedException('no bearer')
      },
    } as unknown as AuthService
    const ctl = new AiProviderController(
      freshService(),
      {} as AiProviderTester,
      rejectingAuth,
      gateway,
    )
    await expect(ctl.setCredential('p', undefined as never, undefined)).rejects.toBeInstanceOf(
      UnauthorizedException,
    )
  })

  // Same invariant, against a body that is present but malformed rather than merely absent — the
  // shape the family-1a review specifically asked every handler to be checked against: an
  // unauthenticated caller with a malformed body must get 401, never the 400 `parseBody` would
  // otherwise produce.
  it('setCredential answers 401, not 400, for an unauthenticated caller with a malformed body', async () => {
    const rejectingAuth = {
      authenticate: () => {
        throw new UnauthorizedException('no bearer')
      },
    } as unknown as AuthService
    const ctl = new AiProviderController(
      freshService(),
      {} as AiProviderTester,
      rejectingAuth,
      gateway,
    )
    await expect(
      ctl.setCredential('p', { credential: 42 } as never, undefined),
    ).rejects.toBeInstanceOf(UnauthorizedException)
  })

  it('test returns the tester result', async () => {
    const tester = {
      test: async () => ({ ok: true, latencyMs: 42 }),
    } as unknown as AiProviderTester
    const service = {
      get: async () => ({ id: 'p' }),
      clearBlock: async () => undefined,
    } as unknown as AiProviderService
    const ctl = new AiProviderController(service, tester, auth, gateway)
    expect(await ctl.test('p', 'Bearer demo-admin')).toEqual({ ok: true, latencyMs: 42 })
  })

  // GET /:id answers 404 for an unknown id; the connection test must not answer the same id with a
  // 200 whose body says it failed, which reads as a provider that exists but cannot be reached.
  it('test answers 404 for an unknown provider instead of a failed-test 200', async () => {
    const tester = { test: jest.fn() } as unknown as AiProviderTester
    const ctl = new AiProviderController(freshService(), tester, auth, gateway)
    await expect(ctl.test('nope', 'Bearer demo-admin')).rejects.toBeInstanceOf(NotFoundException)
    expect(tester.test).not.toHaveBeenCalled()
  })
})
