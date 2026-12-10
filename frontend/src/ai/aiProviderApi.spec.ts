import { afterEach, describe, expect, it } from 'vitest'
import { mockApiFetch } from '@/api/testing'
import { createAiProviderApi } from './aiProviderApi'

describe('createAiProviderApi', () => {
  let api: ReturnType<typeof mockApiFetch> | undefined

  afterEach(() => api?.restore())

  it('sends an id as one encoded path segment on every by-id call', async () => {
    api = mockApiFetch()
    const client = createAiProviderApi(() => 'tok')
    const id = 'a/b?c#d'
    for (let i = 0; i < 6; i++) api.reply(200, {})

    await client.get(id)
    await client.update(id, {} as never)
    await client.setCredential(id, 'secret')
    await client.disable(id)
    await client.remove(id)
    await client.test(id)

    const seg = 'a%2Fb%3Fc%23d'
    expect(api.calls.map((c) => c.url)).toEqual([
      `/api/ai-providers/${seg}`,
      `/api/ai-providers/${seg}`,
      `/api/ai-providers/${seg}/credential`,
      `/api/ai-providers/${seg}/disable`,
      `/api/ai-providers/${seg}`,
      `/api/ai-providers/${seg}/test`,
    ])
  })

  // One action per write route: path and verb (I-24).
  it('calls each gateway route with its path, verb and body', async () => {
    api = mockApiFetch()
    const client = createAiProviderApi(() => 'tok')
    for (let i = 0; i < 13; i++) api.reply(200, {})

    await client.routes()
    await client.setRoute('*', 'p1', 'm1')
    await client.undoRoute('ticket:x')
    await client.clearRoute('ticket:x')
    await client.setGroupRoute('kb', 'p1', 'm1')
    await client.state()
    await client.calls('refused', 50)
    await client.importReport()
    await client.setVerificationMode(true)
    await client.clearBlock('p1')
    await client.takeOverLock()
    await client.prices('p1')
    await client.savePrices('p1', [{ modelId: 'm1', inPerM: 1, outPerM: 2 }])

    expect(api.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'GET /api/ai-providers/routes',
      'PUT /api/ai-providers/routes/*',
      'POST /api/ai-providers/routes/ticket%3Ax/undo',
      'DELETE /api/ai-providers/routes/ticket%3Ax',
      'PUT /api/ai-providers/routes/group/kb',
      'GET /api/ai-providers/state',
      'GET /api/ai-providers/calls?outcome=refused&limit=50',
      'GET /api/ai-providers/import-report',
      'PUT /api/ai-providers/settings',
      'POST /api/ai-providers/p1/clear-block',
      'POST /api/ai-providers/gateway-lock/takeover',
      'GET /api/ai-providers/p1/prices',
      'PUT /api/ai-providers/p1/prices',
    ])
    expect(api.calls[1].body).toEqual({ providerId: 'p1', modelId: 'm1' })
    expect(api.calls[8].body).toEqual({ verificationMode: true })
    expect(api.calls[12].body).toEqual({ models: [{ modelId: 'm1', inPerM: 1, outPerM: 2 }] })
  })
})
