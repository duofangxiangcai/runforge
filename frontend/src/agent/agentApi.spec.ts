import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAgentApi } from './agentApi'

function mockFetch(body: unknown, ok = true) {
  const spy = vi.fn().mockResolvedValue({
    ok,
    status: ok ? 200 : 401,
    statusText: ok ? 'OK' : 'Unauthorized',
    text: async () => JSON.stringify(body),
  })
  vi.stubGlobal('fetch', spy)
  return spy
}

afterEach(() => vi.unstubAllGlobals())

describe('createAgentApi', () => {
  it('attaches the bearer token resolved lazily per call', async () => {
    const spy = mockFetch([])
    const api = createAgentApi(() => 'demo-alice')
    await api.listRuns()
    const [url, init] = spy.mock.calls[0]
    expect(url).toBe('/api/agent/runs')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer demo-alice')
  })

  it('omits Authorization when there is no session token', async () => {
    const spy = mockFetch([])
    await createAgentApi(() => null).bindings()
    const init = spy.mock.calls[0][1]
    expect('Authorization' in (init.headers as Record<string, string>)).toBe(false)
  })

  it('PUTs a binding to the capability-keyed path', async () => {
    const spy = mockFetch({ capability: 'diagram' })
    await createAgentApi(() => 'demo-alice').saveBinding('diagram', {
      agentId: 'diagram-agent',
      promptRef: 'diagram',
      skills: [],
      localOnly: true,
    })
    const [url, init] = spy.mock.calls[0]
    expect(url).toBe('/api/agent/bindings/diagram')
    expect(init.method).toBe('PUT')
  })

  it('throws on a non-ok response', async () => {
    mockFetch(null, false)
    await expect(createAgentApi(() => null).listRuns()).rejects.toThrow(/401/)
  })
})
