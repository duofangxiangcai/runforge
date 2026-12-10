// Gateway tokens (design P§3.3, I-10, I-19, I-23): 'aiw1.<base64url(JSON payload)>.<hex hmac-sha256>'.
// The construction of harness/artifact/attempt-token.ts, re-implemented because the module may not
// import harness/. No table: the signature carries the payload. Revocation is `exp`, plus the
// attempt liveness port (attempt tokens), the host liveness port (host tokens), the run liveness
// port (run tokens) or LiveSpawns (internal tokens), all checked by the caller.
// Nothing here logs; a token or the derived secret must never reach a log line or an error text.
import { createHmac, hkdfSync, randomUUID, timingSafeEqual } from 'node:crypto'
import { parseOptionalMasterKey } from '../crypto/aes-gcm'

export interface TokenPayload {
  k: 'attempt' | 'internal' | 'client' | 'host' | 'run'
  a?: number
  t?: string
  j?: number
  p: string[]
  m?: number
  r?: 'author' | 'review'
  /** Reviewer token: the attempt's author purpose, for the call-time independence check. */
  ap?: string
  /** Internal token: the spawn id, live only while LiveSpawns has it. */
  s?: string
  /** Host token: the session host's name, live only while the host liveness port reports it. */
  h?: string
  /** Run token: the documentation run's id, live only while the run liveness port reports it. */
  u?: string
  exp: number
}

const PREFIX = 'aiw1'
// A host token serves many attempts and no reviewer: nothing that names one may ride on it.
const HOST_KEYS = new Set(['k', 'h', 'p', 'm', 'exp'])
const HKDF_INFO = 'ai-gateway-token'

/**
 * HKDF-SHA256 over the decoded CONNECTOR_SECRET_KEY. Unset or blank: null, so nothing is minted or
 * accepted (no per-boot random secret). Malformed: throws, as the credential store does at boot.
 * The same key derives the same secret, so tokens survive a restart.
 */
export function tokenSecret(connectorSecretKey: string | undefined): Buffer | null {
  const key = parseOptionalMasterKey(connectorSecretKey, 'CONNECTOR_SECRET_KEY')
  if (!key) return null
  return Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), HKDF_INFO, 32))
}

export function mintToken(secret: Buffer, p: TokenPayload): string {
  const signed = `${PREFIX}.${Buffer.from(JSON.stringify(p), 'utf8').toString('base64url')}`
  return `${signed}.${hmac(secret, signed)}`
}

/** The payload when the signature holds, the shape is valid and `exp` has not passed; else null. Never throws. */
export function verifyToken(
  secret: Buffer | null,
  token: string,
  nowMs: number,
): TokenPayload | null {
  if (!secret || typeof token !== 'string') return null
  const parts = token.split('.')
  if (parts.length !== 3 || parts[0] !== PREFIX || !parts[1]) return null
  // Exactly 64 lowercase hex chars, so both buffers are 32 bytes and timingSafeEqual cannot throw.
  if (!/^[0-9a-f]{64}$/.test(parts[2])) return null
  const expected = Buffer.from(hmac(secret, `${PREFIX}.${parts[1]}`), 'hex')
  if (!timingSafeEqual(Buffer.from(parts[2], 'hex'), expected)) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (!isPayload(parsed) || nowMs > parsed.exp) return null
  return parsed
}

/** In-memory set of live host spawns / in-process calls; an internal token is dead once removed. */
export class LiveSpawns {
  private readonly live = new Set<string>()

  add(): string {
    const s = randomUUID()
    this.live.add(s)
    return s
  }

  has(s: string): boolean {
    return this.live.has(s)
  }

  remove(s: string): void {
    this.live.delete(s)
  }
}

function hmac(secret: Buffer, data: string): string {
  return createHmac('sha256', secret).update(data).digest('hex')
}

function isPayload(v: unknown): v is TokenPayload {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
  const c = v as Record<string, unknown>
  const optional = (key: string, ok: (x: unknown) => boolean): boolean =>
    c[key] === undefined || ok(c[key])
  const str = (x: unknown): boolean => typeof x === 'string' && x.length > 0
  const int = (x: unknown): boolean => Number.isSafeInteger(x) && (x as number) >= 0
  return (
    (c.k === 'attempt' ||
      c.k === 'internal' ||
      c.k === 'client' ||
      c.k === 'host' ||
      c.k === 'run') &&
    Array.isArray(c.p) &&
    c.p.every(str) &&
    typeof c.exp === 'number' &&
    Number.isFinite(c.exp) &&
    optional('a', int) &&
    optional('j', int) &&
    optional('m', int) &&
    optional('t', str) &&
    optional('ap', str) &&
    optional('s', str) &&
    optional('h', str) &&
    optional('u', str) &&
    optional('r', (x) => x === 'author' || x === 'review') &&
    (c.k !== 'internal' || str(c.s)) &&
    (c.k !== 'run' || str(c.u)) &&
    (c.k !== 'host' || (str(c.h) && Object.keys(c).every((key) => HOST_KEYS.has(key))))
  )
}
