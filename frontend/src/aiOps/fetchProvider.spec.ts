import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/api'
import { createFetchAiOpsService } from './fetchProvider'
import { CoverageNotReadyError } from './contract'

function mockFetch(init: { status?: number; text?: string }) {
  const status = init.status ?? 200
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: status >= 200 && status < 300,
      status,
      statusText: status === 200 ? 'OK' : 'Error',
      text: () => Promise.resolve(init.text ?? ''),
    }),
  )
}

afterEach(() => vi.unstubAllGlobals())

describe('createFetchAiOpsService — response parsing', () => {
  it('resolves normally on a well-formed 200 body', async () => {
    mockFetch({ status: 200, text: JSON.stringify({ scope: 'org', covered: 1, total: 2 }) })
    const service = createFetchAiOpsService(() => 'tok')
    await expect(service.getCoverage()).resolves.toEqual({ scope: 'org', covered: 1, total: 2 })
  })

  it('still raises CoverageNotReadyError on a 503 (unaffected by the parse fix)', async () => {
    mockFetch({ status: 503, text: '' })
    const service = createFetchAiOpsService(() => 'tok')
    await expect(service.getCoverage()).rejects.toBeInstanceOf(CoverageNotReadyError)
  })

  // A 503 on the Admin refresh is the trigger not being configured, not "no snapshot yet": the card
  // must show the server's reason rather than fall back to the "not collected yet" state.
  it('surfaces the server reason of a 503 on refresh instead of CoverageNotReadyError', async () => {
    const message = 'coverage refresh trigger is not configured (COVERAGE_TRIGGER_URL is unset)'
    mockFetch({ status: 503, text: JSON.stringify({ statusCode: 503, message }) })
    const service = createFetchAiOpsService(() => 'tok')
    const err = await service.refreshCoverage().catch((e: unknown) => e)
    expect(err).not.toBeInstanceOf(CoverageNotReadyError)
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).message).toBe(message)
  })

  // L-0144: an unreachable trigger host answers 502 with its cause; the card shows that sentence.
  it('surfaces the server reason of a 502 on refresh', async () => {
    const message =
      'coverage trigger unreachable: fetch failed (ECONNREFUSED: connect ECONNREFUSED)'
    mockFetch({ status: 502, text: JSON.stringify({ statusCode: 502, message }) })
    const service = createFetchAiOpsService(() => 'tok')
    const err = await service.refreshCoverage().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).message).toBe(message)
  })

  // Every read is snapshot/source-backed: its 503 means "not collected yet / not configured".
  it('maps a 503 on every read to CoverageNotReadyError', async () => {
    mockFetch({ status: 503, text: '' })
    const service = createFetchAiOpsService(() => 'tok')
    await expect(service.getCommitTag()).rejects.toBeInstanceOf(CoverageNotReadyError)
    await expect(service.getMrCycleTime()).rejects.toBeInstanceOf(CoverageNotReadyError)
  })

  // A hung read would otherwise keep the store's loading flag set for good.
  it('bounds every read with a timeout signal, and leaves the Admin refresh unbounded', async () => {
    mockFetch({ status: 200, text: '{}' })
    const service = createFetchAiOpsService(() => 'tok')
    await service.getCoverage()
    await service.refreshCoverage()
    const calls = vi.mocked(fetch).mock.calls
    expect(calls[0][1]?.signal).toBeInstanceOf(AbortSignal)
    expect(calls[1][1]?.signal).toBeUndefined()
  })

  it('turns a malformed 2xx body into ApiError, not a raw JSON SyntaxError', async () => {
    mockFetch({ status: 200, text: '<html>gateway</html>' })
    const service = createFetchAiOpsService(() => 'tok')
    const err = await service.getCoverage().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err).not.toBeInstanceOf(SyntaxError)
  })

  // A read always has content — an empty 200 is a malformed response, not "no
  // content", and must fail the same way instead of silently resolving `undefined as T`.
  it('turns an empty 200 body into ApiError on an endpoint that always has content', async () => {
    mockFetch({ status: 200, text: '' })
    const service = createFetchAiOpsService(() => 'tok')
    const err = await service.getCoverage().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err).not.toBeInstanceOf(SyntaxError)
  })

  it('still resolves undefined on a 204 (no route answers this today, but the wrapper stays correct if one does)', async () => {
    mockFetch({ status: 204, text: '' })
    const service = createFetchAiOpsService(() => 'tok')
    await expect(service.getCoverage()).resolves.toBeUndefined()
  })
})
