import { fixtureDeps, provider } from './__fixtures__/route-fixtures'
import { GatewayRefusal } from './refusal'
import { resolve, type ResolveDeps, type ResolvedRoute } from './resolve'
import type { RouteRow } from './routes'

const row = (purposeId: string, providerId: string, modelId = 'm1'): RouteRow => ({
  purposeId,
  providerId,
  modelId,
  prevProviderId: null,
  prevModelId: null,
  imported: false,
})

function depsWith(rows: RouteRow[], base = fixtureDeps()): ResolveDeps {
  const m = new Map(rows.map((r) => [r.purposeId, r]))
  return { ...base, routes: { get: (id) => m.get(id) } }
}

const ok = (r: ResolvedRoute | GatewayRefusal): ResolvedRoute => {
  if (r instanceof GatewayRefusal) throw r
  return r
}
const code = (r: ResolvedRoute | GatewayRefusal): string =>
  r instanceof GatewayRefusal ? r.code : 'resolved'

describe('resolve', () => {
  it('lets a pin win over the route', () => {
    const d = depsWith([row('kb-answer', 'alpha')])
    const r = ok(resolve({ purpose: 'kb-answer', pin: { providerId: 'beta', modelId: 'm1' } }, d))
    expect(r.model).toBe('beta/m1')
  })

  it('falls from the purpose to its group, then to the default', () => {
    expect(ok(resolve({ purpose: 'kb-answer' }, depsWith([row('*', 'alpha')]))).model).toBe(
      'alpha/m1',
    )
    const r = ok(
      resolve(
        { purpose: 'kb-answer' },
        depsWith([row('*', 'alpha'), row('group:backend-text', 'beta')]),
      ),
    )
    expect(r.model).toBe('beta/m1')
    expect(r.viaGroup).toBe('backend-text')
    const own = ok(
      resolve(
        { purpose: 'kb-answer' },
        depsWith([row('kb-answer', 'alpha'), row('group:backend-text', 'beta')]),
      ),
    )
    expect(own.model).toBe('alpha/m1')
    expect(own.viaGroup).toBeUndefined()
  })

  it('refuses a purpose with no row', () => {
    expect(code(resolve({ purpose: 'kb-answer' }, depsWith([])))).toBe('purpose-unassigned')
  })

  it('refuses a disabled provider, a disabled model and a missing credential', () => {
    const disabled = fixtureDeps([provider('alpha', { status: 'disabled' })])
    expect(code(resolve({ purpose: 'kb-answer' }, depsWith([row('*', 'alpha')], disabled)))).toBe(
      'provider-disabled',
    )
    const noModel = fixtureDeps([
      provider('alpha', { models: [{ modelId: 'm1', displayName: 'M', enabled: false }] }),
    ])
    expect(code(resolve({ purpose: 'kb-answer' }, depsWith([row('*', 'alpha')], noModel)))).toBe(
      'model-disabled',
    )
    const noKey = fixtureDeps(undefined, ['alpha'])
    expect(code(resolve({ purpose: 'kb-answer' }, depsWith([row('*', 'alpha')], noKey)))).toBe(
      'credential-missing',
    )
  })

  it('lets a local provider run without a credential', () => {
    const d = depsWith([row('*', 'ollama')], fixtureDeps(undefined, ['ollama']))
    expect(code(resolve({ purpose: 'kb-answer' }, d))).toBe('resolved')
  })

  it('refuses a tool purpose on a provider without tools', () => {
    const d = depsWith([row('attempt-agent:opencode', 'bridge')])
    expect(code(resolve({ purpose: 'attempt-agent:opencode' }, d))).toBe('wire-mismatch')
  })

  it('refuses an anthropic-wire purpose on an openai provider', () => {
    const d = depsWith([row('docs-workspace', 'alpha')])
    expect(code(resolve({ purpose: 'docs-workspace' }, d))).toBe('wire-mismatch')
    expect(
      code(resolve({ purpose: 'docs-workspace' }, depsWith([row('docs-workspace', 'claude1')]))),
    ).toBe('resolved')
  })

  it('refuses a reviewer on the upstream of its attempt author, by upstream identity', () => {
    const twin = fixtureDeps([
      provider('alpha'),
      provider('alpha2', { baseUrl: 'https://alpha.example.test/v1' }),
      provider('beta'),
    ])
    const d = depsWith(
      [row('attempt-agent:opencode', 'alpha'), row('inner-review', 'alpha2')],
      twin,
    )
    const opts = { authorPurpose: 'attempt-agent:opencode' }
    expect(code(resolve({ purpose: 'inner-review' }, d, opts))).toBe('not-independent')
    expect(code(resolve({ purpose: 'inner-review:opencode' }, d, opts))).toBe('not-independent')
  })

  it('skips independence without an author purpose (replay)', () => {
    const d = depsWith([row('attempt-agent:opencode', 'alpha'), row('inner-review', 'alpha')])
    expect(code(resolve({ purpose: 'inner-review' }, d))).toBe('resolved')
  })

  it('refuses a local-only call on a cloud provider', () => {
    const d = depsWith([row('*', 'alpha')])
    expect(code(resolve({ purpose: 'kb-answer', localOnly: true }, d))).toBe('local-only')
    expect(
      code(resolve({ purpose: 'kb-answer', localOnly: true }, depsWith([row('*', 'ollama')]))),
    ).toBe('resolved')
  })

  it('refuses a blocked provider with the code it was blocked for', () => {
    const exhausted = fixtureDeps([provider('alpha', { blockedReason: 'upstream-exhausted' })])
    expect(code(resolve({ purpose: 'kb-answer' }, depsWith([row('*', 'alpha')], exhausted)))).toBe(
      'upstream-exhausted',
    )
    const rejected = fixtureDeps([
      provider('alpha', { blockedReason: 'upstream-credential-rejected' }),
    ])
    expect(code(resolve({ purpose: 'kb-answer' }, depsWith([row('*', 'alpha')], rejected)))).toBe(
      'upstream-credential-rejected',
    )
  })

  it('asks the verification hook before the blocked check', () => {
    const d: ResolveDeps = {
      ...depsWith([row('*', 'alpha')]),
      verification: () => new GatewayRefusal('paid-call-denied', 'verification'),
    }
    expect(code(resolve({ purpose: 'kb-answer' }, d))).toBe('paid-call-denied')
  })

  it('serves the reserved mock id only for tool-less text purposes', () => {
    const d = depsWith([row('agent-executor', 'mock'), row('attempt-agent:opencode', 'mock')])
    expect(ok(resolve({ purpose: 'agent-executor' }, d)).upstream).toBe('mock|m1')
    expect(code(resolve({ purpose: 'attempt-agent:opencode' }, d))).toBe('wire-mismatch')
  })

  it('sees a route write on the very next call (I-09, in process)', () => {
    const rows = new Map<string, RouteRow>([['kb-answer', row('kb-answer', 'alpha')]])
    const d: ResolveDeps = { ...fixtureDeps(), routes: { get: (id) => rows.get(id) } }
    expect(ok(resolve({ purpose: 'kb-answer' }, d)).providerId).toBe('alpha')
    rows.set('kb-answer', row('kb-answer', 'beta'))
    expect(ok(resolve({ purpose: 'kb-answer' }, d)).providerId).toBe('beta')
  })
})
