import { chatText } from './chat-stream'
import type { HttpModelRoute } from './route'
import { registerVerificationLock } from './verification'

const KEY = 'sk-secret-key-123456'
const paid: HttpModelRoute = {
  providerId: 'paid',
  baseUrl: 'https://paid.example/v1',
  apiModel: 'm',
  apiKey: KEY,
}
const base = { callClass: 'interactive' as const }
const input = { system: 's', userText: 'u' }
const ok = (): Response =>
  new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n', {
    status: 200,
  })

describe('chat-stream verification lock', () => {
  const saved = { ...process.env }
  let fetchSpy: jest.SpyInstance
  beforeEach(() => {
    fetchSpy = jest.spyOn(globalThis, 'fetch')
  })
  afterEach(() => {
    process.env = { ...saved }
    registerVerificationLock(() => null)
    fetchSpy.mockRestore()
  })

  it('refuses a non-loopback route under the env lock before any socket', async () => {
    process.env.MODEL_GATEWAY_VERIFICATION = '1'
    await expect(chatText(paid, input, base)).rejects.toThrow(/verification mode \(env\)/)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('refuses under the DB callback with env unset and the jest lock stubbed out', async () => {
    delete process.env.MODEL_GATEWAY_VERIFICATION
    delete process.env.JEST_WORKER_ID
    registerVerificationLock(() => 'db')
    await expect(chatText(paid, input, base)).rejects.toThrow(/verification mode \(db\)/)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('leaves an injected fetchFn alone', async () => {
    const fetchFn = jest.fn(async () => ok())
    await chatText(paid, input, { ...base, fetchFn })
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })

  it('lets a loopback route through the lock', async () => {
    fetchSpy.mockImplementation(async () => ok())
    const local = { ...paid, baseUrl: 'http://127.0.0.1:9/v1' }
    await chatText(local, input, base)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('K18: a 401 body with the key across char 2000 leaks no key prefix', async () => {
    const body = JSON.stringify({ error: { message: 'x'.repeat(1990) + KEY + ' tail' } })
    const fetchFn = jest.fn(async () => new Response(body, { status: 401 }))
    const err = await chatText(paid, input, { ...base, fetchFn }).catch((e: Error) => e)
    expect((err as Error).message).not.toContain(KEY.slice(0, 8))
  })
})
