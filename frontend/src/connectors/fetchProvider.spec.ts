import { afterEach, describe, expect, it, vi } from 'vitest'
import { createConnectorCredentialService } from './fetchProvider'

afterEach(() => vi.restoreAllMocks())

function stubFetch(status: object) {
  return vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify(status), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  )
}

describe('createConnectorCredentialService', () => {
  it('PUTs the credential with a bearer token and returns status', async () => {
    const f = stubFetch({ configured: true, updatedAt: '2026-06-10T00:00:00.000Z' })
    const svc = createConnectorCredentialService(() => 'demo-alice')
    const out = await svc.store('erpnext', { apiKey: 'k', apiSecret: 's' })

    expect(out.configured).toBe(true)
    const [url, init] = f.mock.calls[0]
    expect(url).toBe('/api/connectors/erpnext/credential')
    expect(init?.method).toBe('PUT')
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer demo-alice')
    expect(JSON.parse(String(init?.body))).toEqual({ apiKey: 'k', apiSecret: 's' })
  })

  it('GETs status', async () => {
    stubFetch({ configured: false })
    const svc = createConnectorCredentialService(() => 'demo-alice')
    expect(await svc.getStatus('erpnext')).toEqual({ configured: false })
  })

  it('DELETEs', async () => {
    const f = stubFetch({ configured: false })
    const svc = createConnectorCredentialService(() => 'demo-alice')
    await svc.clear('erpnext')
    expect(f.mock.calls[0][1]?.method).toBe('DELETE')
  })

  it('POSTs the chain and reads outcomes', async () => {
    const f = stubFetch({ url: 'https://x/a' })
    const svc = createConnectorCredentialService(() => 'tok')
    expect(await svc.chain('/settings', 'gitlab')).toEqual({ url: 'https://x/a' })
    const [url, init] = f.mock.calls[0]
    expect(url).toBe('/api/connectors/oauth/chain')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({ returnTo: '/settings', only: 'gitlab' })
    stubFetch({ gitlab: { at: 'x', result: 'connected' } })
    expect((await svc.outcomes()).gitlab?.result).toBe('connected')
  })

  it('bounds the chain call to 15 s', async () => {
    stubFetch({ url: null })
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    await createConnectorCredentialService(() => 't').chain('/')
    expect(timeout).toHaveBeenCalledWith(15000)
  })
})
