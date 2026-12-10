import { PATH_METADATA } from '@nestjs/common/constants'
import { validateProvider } from './ai-provider.validate'
import { GatewayAdminController } from './api/gateway-admin.controller'
import type { AiProvider } from './ai-provider.types'

function sampleProvider(over: Partial<AiProvider> = {}): AiProvider {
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
    updatedAt: '2026-06-10T00:00:00Z',
    updatedBy: 'admin',
    ...over,
  }
}

describe('validateProvider', () => {
  it('accepts a well-formed provider', () => {
    expect(validateProvider(sampleProvider())).toEqual([])
  })

  // `not null` columns: a missing one was a 500 at the insert (live 2026-11-16, finding m4).
  it('requires each enum field to hold one of its values', () => {
    expect(validateProvider(sampleProvider({ status: undefined as never }))).toContain(
      'status must be one of enabled, disabled',
    )
    expect(validateProvider(sampleProvider({ providerType: 'gemini' as never }))).toContain(
      'providerType must be one of claude, openai, openai-compatible, local',
    )
    expect(validateProvider(sampleProvider({ location: undefined as never }))).toContain(
      'location must be one of local, cloud',
    )
    expect(validateProvider(sampleProvider({ authKind: 'oauth' as never }))).toContain(
      'authKind must be one of bearer, token, basic',
    )
  })

  it('requires id and displayName', () => {
    const errs = validateProvider(sampleProvider({ id: '', displayName: '' }))
    expect(errs).toContain('id is required')
    expect(errs).toContain('displayName is required')
  })

  it('requires baseUrl for openai-compatible / local', () => {
    expect(
      validateProvider(sampleProvider({ providerType: 'openai-compatible', baseUrl: '' })),
    ).toContain('baseUrl is required for openai-compatible / local')
    expect(
      validateProvider(sampleProvider({ providerType: 'local', baseUrl: undefined })),
    ).toContain('baseUrl is required for openai-compatible / local')
    // claude needs no baseUrl
    expect(
      validateProvider(sampleProvider({ providerType: 'claude', baseUrl: undefined })),
    ).toEqual([])
  })

  it('requires exactly one default among enabled models', () => {
    expect(validateProvider(sampleProvider({ defaultModelId: undefined }))).toContain(
      'exactly one enabled model must be the default',
    )
    expect(validateProvider(sampleProvider({ defaultModelId: 'nope' }))).toContain(
      'the default model must be an enabled model',
    )
  })

  it('allows zero enabled models (a draft) with no default', () => {
    expect(
      validateProvider(
        sampleProvider({
          defaultModelId: undefined,
          models: [{ modelId: 'm', displayName: 'M', enabled: false }],
        }),
      ),
    ).toEqual([])
  })

  // `models` is an `AiProviderModel[]` only by type. The save routes coerce the ARRAY and not its
  // elements, so whatever `JSON.parse` produced inside it arrives here — and `p.models.map((m) =>
  // m.modelId)` threw a TypeError on it, which the service turns into a 500 for what is a malformed
  // request. This validator's own contract is "returns all errors at once (no throw)".
  it.each([[[null]], [[undefined]], [[42]], [['m']], [[{}]], [[{ modelId: 7 }]], [[[]]]])(
    'reports %j as a malformed model entry instead of throwing',
    (models) => {
      let errs: string[] = []
      expect(() => {
        errs = validateProvider(
          sampleProvider({ models: models as never, defaultModelId: undefined }),
        )
      }).not.toThrow()
      expect(errs.join('; ')).toMatch(/modelId/)
    },
  )

  it('keeps checking the well-formed entries beside a malformed one', () => {
    const errs = validateProvider(
      sampleProvider({
        models: [null, { modelId: 'm', displayName: 'A', enabled: true }] as never,
        defaultModelId: 'nope',
      }),
    )
    expect(errs.join('; ')).toMatch(/modelId/)
    expect(errs).toContain('the default model must be an enabled model')
  })

  it('rejects duplicate model ids', () => {
    expect(
      validateProvider(
        sampleProvider({
          models: [
            { modelId: 'm', displayName: 'A', enabled: true },
            { modelId: 'm', displayName: 'B', enabled: false },
          ],
        }),
      ),
    ).toContain('model ids must be unique')
  })

  // Gateway fields (model gateway record §5): optional, so a provider saved without them is valid.
  it('accepts the gateway fields within their ranges', () => {
    expect(
      validateProvider(
        sampleProvider({
          billing: 'free',
          warnPct: 100,
          budgetUsd: 0,
          budgetTokens: 1_000,
          dayBudgetUsd: 2.5,
        }),
      ),
    ).toEqual([])
  })

  it('refuses a billing other than paid or free', () => {
    const p = sampleProvider({ billing: 'gratis' as never })
    expect(validateProvider(p)).toContain('billing must be paid or free')
  })

  it.each([0, 101, 50.5])('refuses warnPct %p (an integer 1..100)', (warnPct) => {
    expect(validateProvider(sampleProvider({ warnPct }))).toContain(
      'warnPct must be an integer from 1 to 100',
    )
  })

  it.each(['budgetUsd', 'budgetTokens', 'dayBudgetUsd'] as const)(
    'refuses a negative or non-numeric %s',
    (field) => {
      expect(validateProvider(sampleProvider({ [field]: -1 }))).toContain(
        `${field} must be a number >= 0`,
      )
      expect(validateProvider(sampleProvider({ [field]: '5' as never }))).toContain(
        `${field} must be a number >= 0`,
      )
    },
  )

  it('refuses a provider id reserved in code (mock)', () => {
    expect(validateProvider(sampleProvider({ id: 'mock' }))).toContain(
      'provider id mock is reserved',
    )
  })

  // An id equal to a literal segment the gateway routes register under /ai-providers would be
  // shadowed on GET/PUT /ai-providers/:id. Read from the controller, so a new route is covered.
  const proto = GatewayAdminController.prototype as unknown as Record<string, object>
  const segments = Object.getOwnPropertyNames(proto)
    .filter((name) => name !== 'constructor')
    .map((name) => Reflect.getMetadata(PATH_METADATA, proto[name]) as string | undefined)
    .map((path) => path?.split('/')[0])
    .filter((seg): seg is string => !!seg && !seg.startsWith(':'))
  it.each([...new Set([...segments, 'prices'])])('refuses the route segment %s as an id', (id) => {
    expect(validateProvider(sampleProvider({ id }))).toContain(
      `provider id ${id} is reserved (an /ai-providers route)`,
    )
  })

  it('reads the route segments from the controller', () => {
    expect(segments).toEqual(expect.arrayContaining(['routes', 'state', 'calls', 'settings']))
  })
})
