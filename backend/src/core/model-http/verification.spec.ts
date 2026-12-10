import { isVerificationSafe, registerVerificationLock, verificationLock } from './verification'

const BRIDGE = 'http://127.0.0.1:7100/bridge/v1'

describe('isVerificationSafe', () => {
  it.each([
    'http://127.0.0.1:9000/v1',
    'http://127.4.5.6/v1',
    'http://localhost:3002/api',
    'http://[::1]:8080/v1',
  ])('admits loopback %s', (baseUrl) => {
    expect(isVerificationSafe({ baseUrl }, undefined)).toBe(true)
  })

  it.each([
    'https://openrouter.ai/api/v1',
    'https://api.anthropic.com',
    'http://127.0.0.1.evil.example/v1',
    'http://10.0.0.5/v1',
    'file:///tmp/x',
    'not a url',
    '',
  ])('denies %s', (baseUrl) => {
    expect(isVerificationSafe({ baseUrl }, undefined)).toBe(false)
  })

  it('denies a loopback route with a proxy', () => {
    const route = { baseUrl: 'http://127.0.0.1:9000/v1', proxyUrl: 'http://proxy.example:3128' }
    expect(isVerificationSafe(route, undefined)).toBe(false)
  })

  it('admits the bridge by its whole URL, trailing slash normalised', () => {
    expect(isVerificationSafe({ baseUrl: BRIDGE + '/' }, BRIDGE)).toBe(true)
    expect(
      isVerificationSafe({ baseUrl: 'https://bridge.example/b/' }, 'https://bridge.example/b'),
    ).toBe(true)
  })

  it('denies another path on the bridge origin and any URL when the bridge is unset', () => {
    expect(
      isVerificationSafe(
        { baseUrl: 'https://bridge.example/api/mr-review/ocr/v1' },
        'https://bridge.example/b',
      ),
    ).toBe(false)
    expect(isVerificationSafe({ baseUrl: 'https://bridge.example/b' }, undefined)).toBe(false)
  })
})

describe('verificationLock', () => {
  const saved = { ...process.env }
  afterEach(() => {
    process.env = { ...saved }
    registerVerificationLock(() => null)
  })

  it('names env before jest, jest before the registered callback', () => {
    registerVerificationLock(() => 'db')
    process.env.MODEL_GATEWAY_VERIFICATION = '1'
    expect(verificationLock()).toBe('env')
    delete process.env.MODEL_GATEWAY_VERIFICATION
    expect(verificationLock()).toBe('jest')
  })

  it('falls to the callback, then to null, outside jest', () => {
    delete process.env.JEST_WORKER_ID
    delete process.env.MODEL_GATEWAY_VERIFICATION
    registerVerificationLock(() => 'db')
    expect(verificationLock()).toBe('db')
    registerVerificationLock(() => null)
    expect(verificationLock()).toBeNull()
  })
})
