import { BadRequestException } from '@nestjs/common'
import { fixtureDeps, provider } from './__fixtures__/route-fixtures'
import { GatewayRefusal } from './refusal'
import { resolve } from './resolve'
import { InMemoryRouteRepository, RouteStore } from './routes'

function store(base = fixtureDeps()) {
  return new RouteStore(new InMemoryRouteRepository(), base)
}
const route = (s: RouteStore, purpose: string) =>
  resolve({ purpose }, { ...fixtureDeps(), routes: s })

describe('RouteStore', () => {
  it('writes, reloads from the repository and undoes to the previous value', async () => {
    const repo = new InMemoryRouteRepository()
    const s = new RouteStore(repo, fixtureDeps())
    await s.put('kb-answer', 'alpha', 'm1', 'u')
    const second = await s.put('kb-answer', 'beta', 'm1', 'u')
    expect(second.prevProviderId).toBe('alpha')
    const fresh = new RouteStore(repo, fixtureDeps())
    await fresh.load()
    expect(fresh.get('kb-answer')?.providerId).toBe('beta')
    expect((await s.undo('kb-answer', 'u')).providerId).toBe('alpha')
    await expect(s.undo('kb-answer', 'u')).rejects.toBeInstanceOf(BadRequestException)
  })

  it('makes the next resolve see a write', async () => {
    const s = store()
    await s.put('*', 'alpha', 'm1', 'u')
    expect((route(s, 'kb-answer') as { providerId: string }).providerId).toBe('alpha')
    await s.put('*', 'beta', 'm1', 'u')
    expect((route(s, 'kb-answer') as { providerId: string }).providerId).toBe('beta')
  })

  it('refuses an env-routed purpose, an unknown purpose and an unknown provider', async () => {
    const s = store()
    await expect(s.put('eval-judge', 'alpha', 'm1', 'u')).rejects.toBeInstanceOf(
      BadRequestException,
    )
    await expect(s.put('nonsense', 'alpha', 'm1', 'u')).rejects.toBeInstanceOf(BadRequestException)
    await expect(s.put('kb-answer', 'ghost', 'm1', 'u')).rejects.toMatchObject({
      code: 'provider-disabled',
    })
  })

  it('refuses a wire mismatch at write', async () => {
    await expect(store().put('docs-workspace', 'alpha', 'm1', 'u')).rejects.toMatchObject({
      code: 'wire-mismatch',
    })
  })

  it('refuses a reviewer onto the author upstream, and an author onto the reviewer, by upstream', async () => {
    const twin = fixtureDeps([
      provider('alpha'),
      provider('alpha2', { baseUrl: 'https://alpha.example.test/v1' }),
      provider('beta'),
    ])
    const s = store(twin)
    await s.put('attempt-agent:opencode', 'alpha', 'm1', 'u')
    await expect(s.put('inner-review', 'alpha2', 'm1', 'u')).rejects.toMatchObject({
      code: 'not-independent',
    })
    await s.put('inner-review', 'beta', 'm1', 'u')
    await expect(s.put('attempt-agent:opencode', 'beta', 'm1', 'u')).rejects.toBeInstanceOf(
      GatewayRefusal,
    )
    expect(s.get('inner-review')?.providerId).toBe('beta')
  })

  it('keeps a member that needs tools on its old route when the group moves to a tool-less target', async () => {
    const s = store()
    await s.putGroup('review-lanes', 'alpha', 'm1', 'u')
    expect(route(s, 'inner-review:opencode')).toMatchObject({ providerId: 'alpha' })
    const { kept } = await s.putGroup('review-lanes', 'bridge', 'm1', 'u')
    expect(kept).toEqual([{ purposeId: 'inner-review:opencode', reason: 'needs tools' }])
    expect(s.get('inner-review:opencode')?.providerId).toBe('alpha')
    expect(route(s, 'inner-review')).toMatchObject({ providerId: 'bridge' })
  })

  it('refuses a group id through put', async () => {
    await expect(store().put('group:backend-text', 'alpha', 'm1', 'u')).rejects.toBeInstanceOf(
      BadRequestException,
    )
  })

  it('clears a row', async () => {
    const s = store()
    await s.put('kb-answer', 'alpha', 'm1', 'u')
    await s.clear('kb-answer', 'u')
    expect(s.get('kb-answer')).toBeUndefined()
  })
})
