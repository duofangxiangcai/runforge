import { registerVerificationLock } from '../model-http/verification'
import { fixtureDeps, provider } from './__fixtures__/route-fixtures'
import { GatewayRefusal } from './refusal'
import { resolve } from './resolve'
import { VerificationSwitch, verificationHook } from './verification'

const saved = { ...process.env }
afterEach(() => {
  process.env = { ...saved }
  registerVerificationLock(() => null)
})

function codeFor(providerId: string, list = fixtureDeps().list): string {
  const base = fixtureDeps(list)
  const r = resolve(
    { purpose: 'kb-answer', pin: { providerId, modelId: 'm1' } },
    { ...base, routes: { get: () => undefined }, verification: verificationHook },
  )
  return r instanceof GatewayRefusal ? r.code : 'resolved'
}

const loopback = { baseUrl: 'http://127.0.0.1:9000/v1' }

describe('verificationHook (jest lock on)', () => {
  it('denies a paid cloud row, and a free-labelled one', () => {
    expect(codeFor('alpha')).toBe('paid-call-denied')
    const labelled = [
      provider('alpha', { billing: 'free', baseUrl: 'https://openrouter.ai/api/v1' }),
    ]
    expect(codeFor('alpha', labelled)).toBe('paid-call-denied')
  })

  it('does not trust the id "bridge"', () => {
    const rows = [provider('bridge', { baseUrl: 'https://openrouter.ai/api/v1' })]
    expect(codeFor('bridge', rows)).toBe('paid-call-denied')
  })

  it('denies a loopback row with a proxy, admits it without', () => {
    expect(
      codeFor('p', [provider('p', { ...loopback, proxyUrl: 'http://proxy.example:3128' })]),
    ).toBe('paid-call-denied')
    expect(codeFor('p', [provider('p', loopback)])).toBe('resolved')
  })

  it('denies the OCR proxy path on the bridge origin, admits the bridge URL itself', () => {
    process.env.MODEL_BRIDGE_URL = 'http://bridge.example:7100/bridge/v1'
    const ocr = provider('o', { baseUrl: 'http://bridge.example:7100/api/mr-review/ocr/v1' })
    expect(codeFor('o', [ocr])).toBe('paid-call-denied')
    const bridge = provider('b', { baseUrl: 'http://bridge.example:7100/bridge/v1/' })
    expect(codeFor('b', [bridge])).toBe('resolved')
  })

  it('denies under the env lock with the DB switch off', () => {
    process.env.MODEL_GATEWAY_VERIFICATION = '1'
    registerVerificationLock(() => null)
    expect(codeFor('alpha')).toBe('paid-call-denied')
  })

  it('still denies when the DB switch is off under jest; admits only with the jest lock stubbed', () => {
    registerVerificationLock(() => null)
    expect(codeFor('alpha')).toBe('paid-call-denied')
    delete process.env.JEST_WORKER_ID
    expect(codeFor('alpha')).toBe('resolved')
    process.env.JEST_WORKER_ID = saved.JEST_WORKER_ID
  })
})

describe('VerificationSwitch', () => {
  it('answers db before the first read, and after a failed first read', async () => {
    const sw = new VerificationSwitch(() => Promise.reject(new Error('db blip')))
    expect(sw.lock()).toBe('db')
    await sw.refresh()
    expect(sw.lock()).toBe('db')
  })

  it('follows the setting on refresh and keeps the last value through a blip', async () => {
    let value: boolean | Error = false
    const sw = new VerificationSwitch(() =>
      value instanceof Error ? Promise.reject(value) : Promise.resolve(value),
    )
    await sw.refresh()
    expect(sw.lock()).toBeNull()
    value = true
    await sw.refresh()
    expect(sw.lock()).toBe('db')
    value = false
    await sw.refresh()
    value = new Error('blip')
    await sw.refresh()
    expect(sw.lock()).toBeNull()
  })

  it('registers itself as the transport callback', async () => {
    delete process.env.JEST_WORKER_ID
    delete process.env.MODEL_GATEWAY_VERIFICATION
    const sw = new VerificationSwitch(() => Promise.resolve(false))
    sw.register()
    const { verificationLock } = await import('../model-http/verification')
    expect(verificationLock()).toBe('db')
    await sw.refresh()
    expect(verificationLock()).toBeNull()
    process.env.JEST_WORKER_ID = saved.JEST_WORKER_ID
  })
})
