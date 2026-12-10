import { Logger } from '@nestjs/common'
import * as crypto from 'node:crypto'
import { LiveSpawns, mintToken, tokenSecret, verifyToken, type TokenPayload } from './tokens'

// Wraps the real compare so the spec can see that verification goes through it.
jest.mock('node:crypto', () => {
  const actual = jest.requireActual<typeof import('node:crypto')>('node:crypto')
  return { ...actual, timingSafeEqual: jest.fn(actual.timingSafeEqual) }
})

const KEY = 'ab'.repeat(32)
const OTHER_KEY = 'cd'.repeat(32)
const NOW = 1_800_000_000_000

function attemptPayload(over: Partial<TokenPayload> = {}): TokenPayload {
  return {
    k: 'attempt',
    a: 42,
    t: 'T-7',
    j: 9,
    p: ['attempt-agent:opencode'],
    m: 1_000_000,
    r: 'author',
    exp: NOW + 60_000,
    ...over,
  }
}

function secret(key = KEY): Buffer {
  const s = tokenSecret(key)
  if (!s) throw new Error('test key did not derive a secret')
  return s
}

describe('gateway tokens', () => {
  it('round-trips a payload in the aiw1.<b64url json>.<hex hmac> format', () => {
    const payload = attemptPayload({ ap: 'attempt-agent:claude-code' })
    const token = mintToken(secret(), payload)
    expect(token).toMatch(/^aiw1\.[A-Za-z0-9_-]+\.[0-9a-f]{64}$/)
    expect(verifyToken(secret(), token, NOW)).toEqual(payload)
  })

  it('round-trips a host token', () => {
    const payload: TokenPayload = { k: 'host', h: 'spec-host-1', p: ['author'], exp: NOW + 1000 }
    expect(verifyToken(secret(), mintToken(secret(), payload), NOW)).toEqual(payload)
    const metered: TokenPayload = { ...payload, m: 1_000_000 }
    expect(verifyToken(secret(), mintToken(secret(), metered), NOW)).toEqual(metered)
  })

  it('derives the secret with HKDF-SHA256, info ai-gateway-token, from the key bytes', () => {
    const expected = Buffer.from(
      crypto.hkdfSync('sha256', Buffer.from(KEY, 'hex'), Buffer.alloc(0), 'ai-gateway-token', 32),
    )
    expect(secret().equals(expected)).toBe(true)
    expect(secret().equals(Buffer.from(KEY, 'hex'))).toBe(false)
  })

  it('refuses a tampered payload, a tampered signature and a wrong secret', () => {
    const token = mintToken(secret(), attemptPayload())
    const [prefix, , sig] = token.split('.')
    const forgedBody = Buffer.from(JSON.stringify(attemptPayload({ m: 999_999_999 }))).toString(
      'base64url',
    )
    expect(verifyToken(secret(), `${prefix}.${forgedBody}.${sig}`, NOW)).toBeNull()
    const flipped = sig.slice(0, -1) + (sig.endsWith('0') ? '1' : '0')
    expect(verifyToken(secret(), token.slice(0, -64) + flipped, NOW)).toBeNull()
    expect(verifyToken(secret(OTHER_KEY), token, NOW)).toBeNull()
  })

  it('refuses a token whose exp has passed', () => {
    const token = mintToken(secret(), attemptPayload({ exp: NOW - 1 }))
    expect(verifyToken(secret(), token, NOW)).toBeNull()
  })

  it('compares signatures with timingSafeEqual', () => {
    const compare = jest.mocked(crypto.timingSafeEqual)
    const token = mintToken(secret(), attemptPayload())
    compare.mockClear()
    expect(verifyToken(secret(OTHER_KEY), token, NOW)).toBeNull()
    expect(verifyToken(secret(), token, NOW)).not.toBeNull()
    expect(compare).toHaveBeenCalledTimes(2)
  })

  it('returns null, never throws, on malformed input', () => {
    const good = mintToken(secret(), attemptPayload())
    const [, body, sig] = good.split('.')
    const cases: unknown[] = [
      '',
      'aiw1.',
      'aiw1..',
      `${body}.${sig}`,
      `aiw2.${body}.${sig}`,
      `aiw1.${body}.${sig}.x`,
      `aiw1.${body}.${sig.toUpperCase()}`,
      `aiw1.${body}.${'é'.repeat(64)}`,
      `aiw1.${body}.${sig.slice(2)}`,
      undefined,
      42,
    ]
    for (const c of cases) expect(verifyToken(secret(), c as string, NOW)).toBeNull()
  })

  it('refuses a correctly signed body that is not a valid payload', () => {
    const host = { k: 'host', h: 'spec-host-1', p: ['author'], exp: NOW + 1_000 }
    const bad: unknown[] = [
      123,
      null,
      { ...attemptPayload(), k: 'session' },
      { ...attemptPayload(), p: 'attempt-agent:opencode' },
      { ...attemptPayload(), p: [1] },
      { ...attemptPayload(), exp: '9999999999999' },
      { ...attemptPayload(), a: '42' },
      { ...attemptPayload(), m: -1 },
      { ...attemptPayload(), r: 'admin' },
      // An internal token must carry a spawn id, or it could not be revoked at spawn end.
      { k: 'internal', p: ['textgen:relay'], exp: NOW + 1_000 },
      // A host token must name its host, or no liveness port could revoke it.
      { k: 'host', p: ['author'], exp: NOW + 1_000 },
      { k: 'host', h: '', p: ['author'], exp: NOW + 1_000 },
      { k: 'host', h: 7, p: ['author'], exp: NOW + 1_000 },
      // It serves many attempts and no reviewer: only k, h, p, m and exp may ride on it.
      { ...host, a: 42 },
      { ...host, t: 'T-7' },
      { ...host, j: 9 },
      { ...host, r: 'author' },
      { ...host, ap: 'author' },
      { ...host, s: 's' },
    ]
    for (const b of bad) {
      expect(verifyToken(secret(), mintToken(secret(), b as TokenPayload), NOW)).toBeNull()
    }
  })

  it('without a key derives no secret and accepts nothing', () => {
    expect(tokenSecret(undefined)).toBeNull()
    expect(tokenSecret('')).toBeNull()
    expect(tokenSecret('   ')).toBeNull()
    const token = mintToken(secret(), attemptPayload())
    expect(verifyToken(null, token, NOW)).toBeNull()
  })

  it('refuses a malformed key instead of reading it as unset', () => {
    expect(() => tokenSecret('not-hex')).toThrow(/CONNECTOR_SECRET_KEY/)
  })

  it('a token minted before a restart verifies with the secret derived again from the same key', () => {
    const token = mintToken(secret(), attemptPayload())
    const afterRestart = tokenSecret(KEY)
    expect(verifyToken(afterRestart, token, NOW)).toEqual(attemptPayload())
  })

  it('an internal token whose spawn was removed is reported dead by LiveSpawns', () => {
    const spawns = new LiveSpawns()
    const s = spawns.add()
    const other = spawns.add()
    expect(s).not.toEqual(other)
    const token = mintToken(secret(), { k: 'internal', p: ['textgen:relay'], s, exp: NOW + 1_000 })
    const payload = verifyToken(secret(), token, NOW)
    expect(payload?.s).toBe(s)
    expect(spawns.has(s)).toBe(true)
    spawns.remove(s)
    expect(spawns.has(s)).toBe(false)
    expect(spawns.has(other)).toBe(true)
  })

  it('never writes a token or the derived secret to a logger or the console', () => {
    const captured: unknown[] = []
    const sink = (...args: unknown[]): void => {
      captured.push(...args)
    }
    const spies = [
      ...(['log', 'warn', 'error', 'debug', 'verbose', 'fatal'] as const).map((m) =>
        jest.spyOn(Logger.prototype, m).mockImplementation(sink),
      ),
      ...(['log', 'warn', 'error', 'debug', 'verbose', 'fatal'] as const).map((m) =>
        jest.spyOn(Logger, m).mockImplementation(sink),
      ),
      ...(['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
        jest.spyOn(console, m).mockImplementation(sink),
      ),
    ]
    try {
      const s = secret()
      const tokens = [
        mintToken(s, attemptPayload()),
        mintToken(s, attemptPayload({ exp: NOW - 1 })),
        mintToken(s, { k: 'internal', p: ['textgen:relay'], exp: NOW + 1 }),
      ]
      for (const t of tokens) {
        verifyToken(s, t, NOW)
        verifyToken(secret(OTHER_KEY), t, NOW)
        verifyToken(null, t, NOW)
        verifyToken(s, t.slice(0, -2), NOW)
      }
      const text = captured.map((c) => (typeof c === 'string' ? c : JSON.stringify(c))).join('\n')
      for (const t of tokens) expect(text).not.toContain(t)
      expect(text).not.toContain('aiw1.')
      expect(text).not.toContain(s.toString('hex'))
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
  })
})
