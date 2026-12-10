import * as crypto from 'node:crypto'
import {
  DEFAULT_SCRYPT_PARAMS,
  hashPassword,
  isPasswordHash,
  verifyPassword,
} from './password-hash'

// Every comparison has to go through timingSafeEqual; wrapped so a test can see that it did.
jest.mock('node:crypto', () => {
  const actual = jest.requireActual<typeof import('node:crypto')>('node:crypto')
  return { ...actual, timingSafeEqual: jest.fn(actual.timingSafeEqual) }
})

const CHEAP = { N: 1024, r: 8, p: 1 }

describe('password-hash (L-0121)', () => {
  beforeEach(() => jest.mocked(crypto.timingSafeEqual).mockClear())

  it('hashes with the stated default parameters in the self-describing form', async () => {
    const stored = await hashPassword('correct horse')
    const [scheme, n, r, p, salt, key] = stored.split('$')
    expect(scheme).toBe('scrypt')
    expect({ N: Number(n), r: Number(r), p: Number(p) }).toEqual({ N: 2 ** 15, r: 8, p: 3 })
    expect(DEFAULT_SCRYPT_PARAMS).toEqual({ N: 2 ** 15, r: 8, p: 3 })
    expect(Buffer.from(salt, 'base64')).toHaveLength(16)
    expect(Buffer.from(key, 'base64')).toHaveLength(64)
    expect(await verifyPassword(stored, 'correct horse')).toEqual({ ok: true, legacy: false })
  })

  it('salts every hash: the same password never gives the same stored value', async () => {
    const a = await hashPassword('same', CHEAP)
    const b = await hashPassword('same', CHEAP)
    expect(a).not.toBe(b)
    expect(isPasswordHash(a)).toBe(true)
  })

  it('verifies a hashed value with the parameters it carries, not the defaults', async () => {
    const stored = await hashPassword('pw-1', CHEAP)
    expect(stored.startsWith('scrypt$1024$8$1$')).toBe(true)
    expect(await verifyPassword(stored, 'pw-1')).toEqual({ ok: true, legacy: false })
    expect(crypto.timingSafeEqual).toHaveBeenCalledTimes(1)
  })

  it('refuses a wrong password against a hashed value', async () => {
    const stored = await hashPassword('pw-1', CHEAP)
    for (const wrong of ['pw-2', 'pw-1 ', '', 'PW-1']) {
      expect(await verifyPassword(stored, wrong)).toEqual({ ok: false, legacy: false })
    }
  })

  it('verifies a plaintext value as legacy, in constant time, for any input length', async () => {
    expect(await verifyPassword('demo', 'demo')).toEqual({ ok: true, legacy: true })
    // Unequal lengths must not make timingSafeEqual throw (an oracle of its own).
    expect(await verifyPassword('demo', 'demo-but-longer')).toEqual({ ok: false, legacy: true })
    expect(await verifyPassword('demo', '')).toEqual({ ok: false, legacy: true })
    expect(await verifyPassword('demo', 'demx')).toEqual({ ok: false, legacy: true })
    expect(crypto.timingSafeEqual).toHaveBeenCalledTimes(4)
  })

  it('fails closed on a malformed hashed value, never comparing it as plaintext', async () => {
    const malformed = [
      'scrypt$',
      'scrypt$1024$8$1$c2FsdA==',
      'scrypt$1000$8$1$c2FsdHNhbHQ=$a2V5a2V5a2V5a2V5a2V5',
      'scrypt$2097152$8$1$c2FsdHNhbHQ=$a2V5a2V5a2V5a2V5a2V5',
      'scrypt$1024$64$1$c2FsdHNhbHQ=$a2V5a2V5a2V5a2V5a2V5',
      'scrypt$1024$8$0$c2FsdHNhbHQ=$a2V5a2V5a2V5a2V5a2V5',
      'scrypt$1024$8$1$$a2V5a2V5a2V5a2V5a2V5',
      'scrypt$1024$8$1$c2FsdHNhbHQ=$a2V5',
    ]
    for (const stored of malformed) {
      expect(await verifyPassword(stored, stored)).toEqual({ ok: false, legacy: false })
    }
  })
})
