import { resolveHttpModel } from './providers'

const env =
  (values: Record<string, string>) =>
  (k: string): string | undefined =>
    values[k]

describe('resolveHttpModel', () => {
  it('routes an openrouter model to OpenRouter with the provider prefix taken off', () => {
    expect(
      resolveHttpModel(
        'openrouter/xiaomi/mimo-v2.6-pro',
        env({ HARNESS_OPENCODE_API_KEY: 'sk-or', HARNESS_OPENCODE_PROVIDER: 'openrouter' }),
      ),
    ).toEqual({
      ok: true,
      route: {
        providerId: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        apiModel: 'xiaomi/mimo-v2.6-pro',
        apiKey: 'sk-or',
      },
    })
  })

  it('reads the key as opencode-go when no provider is named, as opencode does', () => {
    const result = resolveHttpModel(
      'opencode-go/deepseek-v4-flash',
      env({ HARNESS_OPENCODE_API_KEY: 'sk-go' }),
    )
    expect(result).toMatchObject({
      ok: true,
      route: { baseUrl: 'https://opencode.ai/zen/go/v1', apiModel: 'deepseek-v4-flash' },
    })
  })

  it('serves opencode/ models with an opencode-go key, as opencode does', () => {
    const result = resolveHttpModel(
      'opencode/deepseek-v4-flash-free',
      env({ HARNESS_OPENCODE_API_KEY: 'sk-go' }),
    )
    expect(result).toMatchObject({
      ok: true,
      route: { providerId: 'opencode', baseUrl: 'https://opencode.ai/zen/v1', apiKey: 'sk-go' },
    })
  })

  it('refuses a model on another provider than the key, naming both', () => {
    const result = resolveHttpModel(
      'openrouter/x/y',
      env({ HARNESS_OPENCODE_API_KEY: 'sk-go', HARNESS_OPENCODE_PROVIDER: 'opencode-go' }),
    )
    expect(result.ok).toBe(false)
    expect(!result.ok && result.reason).toMatch(
      /openrouter.*opencode-go.*HARNESS_OPENCODE_PROVIDER/,
    )
  })

  it.each(['bare-model', 'xiaomi/mimo', 'openrouter/', '/x'])('refuses %j', (id) => {
    const result = resolveHttpModel(id, env({ HARNESS_OPENCODE_API_KEY: 'k' }))
    expect(result.ok).toBe(false)
    expect(!result.ok && result.reason).toContain('names no HTTP provider')
  })

  it('refuses without a key, and never echoes one', () => {
    const empty = resolveHttpModel('openrouter/x', env({ HARNESS_OPENCODE_API_KEY: '  ' }))
    expect(empty).toEqual({ ok: false, reason: 'HARNESS_OPENCODE_API_KEY is empty' })
    const wrong = resolveHttpModel(
      'openrouter/x',
      env({ HARNESS_OPENCODE_API_KEY: 'sk-secret-1', HARNESS_OPENCODE_PROVIDER: 'opencode' }),
    )
    expect(JSON.stringify(wrong)).not.toContain('sk-secret-1')
  })
})

describe('resolveHttpModel: the model bridge', () => {
  it('routes bridge/<model> to the bridge with its own bearer', () => {
    expect(
      resolveHttpModel(
        'bridge/sonnet',
        env({
          MODEL_BRIDGE_URL: 'http://127.0.0.1:3002/api/model-bridge/v1',
          MODEL_BRIDGE_TOKEN: 't',
        }),
      ),
    ).toEqual({
      ok: true,
      route: {
        providerId: 'bridge',
        baseUrl: 'http://127.0.0.1:3002/api/model-bridge/v1',
        apiModel: 'sonnet',
        apiKey: 't',
      },
    })
  })

  it('refuses the bridge without its URL or its token', () => {
    expect(resolveHttpModel('bridge/sonnet', env({ MODEL_BRIDGE_TOKEN: 't' }))).toEqual({
      ok: false,
      reason: expect.stringContaining('MODEL_BRIDGE_URL'),
    })
    expect(resolveHttpModel('bridge/sonnet', env({ MODEL_BRIDGE_URL: 'http://b/v1' })).ok).toBe(
      false,
    )
  })
})
