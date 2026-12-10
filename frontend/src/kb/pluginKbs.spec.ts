import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchPluginKbs } from './pluginKbs'

describe('fetchPluginKbs', () => {
  afterEach(() => vi.restoreAllMocks())

  it('GETs /api/kb/plugin-kbs with the bearer and returns the list', async () => {
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(
          JSON.stringify([{ id: 'pk', label: 'Paradise Knowledge', modes: ['ingested', 'cli'] }]),
          { status: 200 },
        ),
      )
    const list = await fetchPluginKbs('tok')
    expect(list).toEqual([{ id: 'pk', label: 'Paradise Knowledge', modes: ['ingested', 'cli'] }])
    expect(spy).toHaveBeenCalledWith(
      '/api/kb/plugin-kbs',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer tok' }),
      }),
    )
  })

  it('returns [] on a non-OK response', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 500 }))
    expect(await fetchPluginKbs('tok')).toEqual([])
  })

  it('returns [] when fetch rejects (fail-soft)', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network'))
    expect(await fetchPluginKbs('tok')).toEqual([])
  })
})
