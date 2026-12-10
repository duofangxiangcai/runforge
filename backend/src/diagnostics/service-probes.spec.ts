import { BadRequestException } from '@nestjs/common'
import type { AiProviderView, ConnectionTestResult, GatewayStateView } from '../core/ai-provider'
import { PgVectorKbStore } from '../core/kb/pgvector-kb-store'
import type { ReloadableState } from '../core/settings/reloadable'
import {
  connectorProbe,
  erpnextServiceIdentityProbe,
  featuresProbe,
  gatewayProbe,
  kbStoreProbe,
  providerProbes,
} from './service-probes'
import type { DiagnosticCheck } from './diagnostics.types'
import { ERPNEXT_CREDENTIAL_MISSING_CODE } from '../relay/frappe-client.factory'

const signal = new AbortController().signal
const rows = async (p: { run(s: AbortSignal): Promise<unknown> }) =>
  (await p.run(signal)) as DiagnosticCheck[]

describe('connectorProbe', () => {
  it('maps each credential and the OAuth client to a row', async () => {
    const run = jest.fn(async () => ({
      results: [
        { key: 'GITLAB_TOKEN', label: 'GitLab token', ok: true, account: 'bot' },
        { key: 'KB_GITLAB_TOKEN', ok: false, error: '401' },
      ],
      oauth: { ok: false, reason: 'not-configured' as const },
    }))
    const out = await rows(connectorProbe('gitlab', run as never))
    expect(run).toHaveBeenCalledWith('gitlab')
    expect(out.map((r) => [r.id, r.status])).toEqual([
      ['gitlab:GITLAB_TOKEN', 'ok'],
      ['gitlab:KB_GITLAB_TOKEN', 'fail'],
      ['gitlab:oauth', 'not-configured'],
    ])
    expect(out[1].reason).toBe('401')
  })

  it('keeps only the status part of a tester error, never the body', async () => {
    const run = async () => ({
      results: [{ key: 'GITLAB_TOKEN', ok: false, error: '401: {"detail":"SECRETMARKER"}' }],
    })
    const out = await rows(connectorProbe('gitlab', run as never))
    expect(out[0].reason).toBe('401')
  })

  it('is not-configured, without running the test, when the group is not configured', async () => {
    const run = jest.fn()
    const out = await connectorProbe('erpnext', run as never, () => false).run(signal)
    expect(out).toMatchObject({ status: 'not-configured' })
    expect(run).not.toHaveBeenCalled()
  })
})

describe('erpnextServiceIdentityProbe', () => {
  const bot = { username: 'workflow-sweep-bot', role: 'system' } as never
  const missing = () =>
    Promise.reject(new BadRequestException({ code: ERPNEXT_CREDENTIAL_MISSING_CODE }))

  it('fails, naming the identity and the effect, when the reader has no credential', async () => {
    const out = await erpnextServiceIdentityProbe(
      bot,
      'every sweep skips',
      () => true,
      missing,
    ).run(signal)
    expect(out).toMatchObject({
      status: 'fail',
      reason: 'no ERPNext credential for workflow-sweep-bot: every sweep skips',
    })
  })

  it('is ok when the reader resolves a credential', async () => {
    const resolve = jest.fn(async () => ({}))
    const out = await erpnextServiceIdentityProbe(bot, 'x', () => true, resolve).run(signal)
    expect(out).toEqual({ status: 'ok' })
    expect(resolve).toHaveBeenCalledWith(bot)
  })

  it('is not-configured without an ERPNext base URL, without resolving', async () => {
    const resolve = jest.fn()
    const out = await erpnextServiceIdentityProbe(bot, 'x', () => false, resolve).run(signal)
    expect(out).toMatchObject({ status: 'not-configured' })
    expect(resolve).not.toHaveBeenCalled()
  })

  it('rethrows any other error for the probe runner to report', async () => {
    const boom = () => Promise.reject(new Error('boom'))
    await expect(
      erpnextServiceIdentityProbe(bot, 'x', () => true, boom).run(signal),
    ).rejects.toThrow('boom')
  })
})

describe('kbStoreProbe', () => {
  it('reports the index version and document count of a pgvector store', async () => {
    const store = Object.create(PgVectorKbStore.prototype)
    store.indexVersion = async () => 7
    store.liveDocumentCount = async () => 1234
    expect(await kbStoreProbe(store).run(signal)).toEqual({
      status: 'ok',
      reason: 'index version 7, 1234 live documents',
    })
  })

  it('is not-configured for any other store', async () => {
    expect(await kbStoreProbe({}).run(signal)).toMatchObject({
      status: 'not-configured',
      hint: 'KB_PG_HOST',
    })
  })

  it('rejects when the store cannot be read, so the runner reports a fail', async () => {
    const store = Object.create(PgVectorKbStore.prototype)
    store.indexVersion = async () => {
      throw new Error('connection refused')
    }
    store.liveDocumentCount = async () => 0
    await expect(kbStoreProbe(store).run(signal)).rejects.toThrow('connection refused')
  })
})

describe('providerProbes', () => {
  const view = (id: string, status: 'enabled' | 'disabled') =>
    ({ id, displayName: `Provider ${id}`, status }) as AiProviderView

  it('tests enabled providers only and grades the result', async () => {
    const results: Record<string, ConnectionTestResult> = {
      a: { ok: true, latencyMs: 1, proved: 'credential accepted' },
      b: { ok: true, latencyMs: 1, proved: 'endpoint reachable' },
      c: { ok: false, latencyMs: 1, error: 'HTTP 401' },
    }
    const test = jest.fn(async (id: string) => results[id])
    const list = async () => [
      view('a', 'enabled'),
      view('b', 'enabled'),
      view('c', 'enabled'),
      view('d', 'disabled'),
    ]
    const out = await rows(providerProbes(list, test))
    expect(out.map((r) => [r.id, r.status, r.label])).toEqual([
      ['provider:a', 'ok', 'Provider a'],
      ['provider:b', 'warn', 'Provider b'],
      ['provider:c', 'fail', 'Provider c'],
    ])
    expect(out[2].reason).toBe('HTTP 401')
    expect(test).not.toHaveBeenCalledWith('d')
  })

  it('keeps a provider response body out of the reason', async () => {
    const test = async () => ({
      ok: false,
      latencyMs: 0,
      error: 'credential rejected (401): <html>SECRETMARKER</html>',
    })
    const out = await rows(providerProbes(async () => [view('a', 'enabled')], test))
    expect(out[0].reason).toBe('credential rejected (401)')
  })

  it('names a forbidden request and a missing connection instead of "test failed"', async () => {
    const errors: Record<string, string> = {
      a: 'request forbidden (403): {"error":{"message":"Request not allowed"}}',
      b: 'fetch failed',
    }
    const test = async (id: string) => ({ ok: false, latencyMs: 0, error: errors[id] })
    const out = await rows(
      providerProbes(async () => [view('a', 'enabled'), view('b', 'enabled')], test),
    )
    expect(out.map((r) => [r.reason, r.hint])).toEqual([
      ['request forbidden (403)', expect.stringContaining('Region')],
      ['fetch failed', undefined],
    ])
  })

  it('times out one slow provider without losing the others', async () => {
    const test = (id: string) =>
      id === 'slow'
        ? new Promise<ConnectionTestResult>(() => {})
        : Promise.resolve({ ok: true, latencyMs: 1, proved: 'credential accepted' as const })
    const list = async () => [view('slow', 'enabled'), view('fast', 'enabled')]
    const out = await rows(providerProbes(list, test, 20))
    expect(out.map((r) => [r.id, r.status, r.reason])).toEqual([
      ['provider:slow', 'fail', 'timeout after 20 ms'],
      ['provider:fast', 'ok', undefined],
    ])
  })

  it('fails when no provider is enabled', async () => {
    const out = await rows(providerProbes(async () => [view('d', 'disabled')], jest.fn()))
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({
      id: 'providers',
      status: 'fail',
      reason: 'no enabled AI provider',
    })
  })
})

describe('gatewayProbe', () => {
  const state = (over: Partial<GatewayStateView> = {}) =>
    ({
      tokenSecretMissing: false,
      blocked: [],
      unpricedPaidRoutes: [],
      ...over,
    }) as GatewayStateView

  it('is ok on a clean state', async () => {
    expect(await gatewayProbe(async () => state()).run(signal)).toEqual({ status: 'ok' })
  })

  it('warns on a missing token secret', async () => {
    const out = await gatewayProbe(async () => state({ tokenSecretMissing: true })).run(signal)
    expect(out).toMatchObject({ status: 'warn' })
  })

  it('names blocked providers and unpriced routes', async () => {
    const out = (await gatewayProbe(async () =>
      state({
        blocked: [{ providerId: 'p1', reason: 'budget' }],
        unpricedPaidRoutes: [{ routeId: 'r1', providerId: 'p2', modelId: 'm2' }],
      }),
    ).run(signal)) as { status: string; reason: string }
    expect(out.status).toBe('warn')
    expect(out.reason).toContain('p1 (budget)')
    expect(out.reason).toContain('p2:m2')
  })

  it('names a model shared by several routes once', async () => {
    const route = (routeId: string) => ({ routeId, providerId: 'p2', modelId: 'm2' })
    const out = (await gatewayProbe(async () =>
      state({ unpricedPaidRoutes: [route('r1'), route('r2'), route('r3')] }),
    ).run(signal)) as { reason: string }
    expect(out.reason).toBe('unpriced paid routes: p2:m2')
  })
})

describe('featuresProbe', () => {
  const st = (label: string, variant: ReloadableState['variant']): ReloadableState => ({
    label,
    variant,
    reason: `${label} reason`,
    keys: ['A_KEY', 'B_KEY'] as never,
  })

  it('warns once per mock or unavailable feature', async () => {
    const out = await rows(
      featuresProbe(() => [st('One', 'real'), st('Two', 'mock'), st('Three', 'unavailable')]),
    )
    expect(out.map((r) => [r.id, r.status])).toEqual([
      ['feature:Two', 'warn'],
      ['feature:Three', 'warn'],
    ])
    expect(out[0]).toMatchObject({ reason: 'Two reason', hint: 'A_KEY, B_KEY' })
  })

  it('leaves Open Code Review to its own probe', async () => {
    const out = await featuresProbe(() => [st('Open Code Review', 'unavailable')]).run(signal)
    expect(out).toEqual({ status: 'ok' })
  })

  it('is one ok row when every feature is real', async () => {
    expect(await featuresProbe(() => [st('One', 'real')]).run(signal)).toEqual({ status: 'ok' })
  })
})
