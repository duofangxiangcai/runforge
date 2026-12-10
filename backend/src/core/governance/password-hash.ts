import { createHash, randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto'

// Local login passwords at rest (L-0121). A stored value is self-describing:
//
//   scrypt$<N>$<r>$<p>$<salt, base64>$<key, base64>
//
// so the cost can be raised later without a migration: every stored hash carries the parameters it
// was made with, and verifyPassword reads them back from the value rather than from these defaults.
//
// Defaults: N = 2^15, r = 8, p = 3, a 16-byte random salt per password, a 64-byte key. That is one of
// the equal-cost scrypt settings in the OWASP Password Storage Cheat Sheet (the N = 2^17, p = 1
// baseline traded for p = 3 at a quarter of the memory): 32 MiB and roughly 0.35 s per call, on
// libuv's thread pool, so at most four logins hash at once and the memory peak stays near 128 MiB.
export interface ScryptParams {
  N: number
  r: number
  p: number
}

export const DEFAULT_SCRYPT_PARAMS: ScryptParams = { N: 2 ** 15, r: 8, p: 3 }

const PREFIX = 'scrypt$'
const SALT_BYTES = 16
const KEY_BYTES = 64

// Bounds on what verifyPassword accepts from a stored value. The row comes from our own database,
// but a corrupt or hand-written one must fail closed rather than allocate gigabytes.
const MAX_N = 2 ** 20
const MAX_R = 16
const MAX_P = 16

function derive(
  password: string,
  salt: Buffer,
  keylen: number,
  params: ScryptParams,
): Promise<Buffer> {
  // scrypt needs about 128 * N * r bytes; Node's default `maxmem` (32 MiB) refuses exactly the
  // default setting, so the limit is stated per call with headroom.
  const options: ScryptOptions = { ...params, maxmem: 256 * params.N * params.r }
  return new Promise((resolve, reject) =>
    scrypt(password, salt, keylen, options, (err, key) => (err ? reject(err) : resolve(key))),
  )
}

export async function hashPassword(
  password: string,
  params: ScryptParams = DEFAULT_SCRYPT_PARAMS,
): Promise<string> {
  const salt = randomBytes(SALT_BYTES)
  const key = await derive(password, salt, KEY_BYTES, params)
  return [
    'scrypt',
    params.N,
    params.r,
    params.p,
    salt.toString('base64'),
    key.toString('base64'),
  ].join('$')
}

// Whether a stored value is in the hashed form. Anything else is a legacy plaintext row (written
// before L-0121, or straight into the table by hand) or the SSO sentinel.
export function isPasswordHash(stored: string): boolean {
  return stored.startsWith(PREFIX)
}

// Checks `password` against a stored value of either form, in constant time with respect to the
// stored secret. `legacy` is true when the stored value is plaintext, so the caller can upgrade the
// row after a successful match. A value that starts with `scrypt$` but does not parse is treated as
// a hash that matches nothing: it is never compared as plaintext, which is what keeps a hashed row
// from ever being taken for a plaintext one.
export async function verifyPassword(
  stored: string,
  password: string,
): Promise<{ ok: boolean; legacy: boolean }> {
  if (!isPasswordHash(stored)) {
    return { ok: sameSecret(stored, password), legacy: true }
  }
  const parsed = parseHash(stored)
  if (!parsed) return { ok: false, legacy: false }
  try {
    const key = await derive(password, parsed.salt, parsed.key.length, parsed.params)
    return { ok: timingSafeEqual(key, parsed.key), legacy: false }
  } catch {
    return { ok: false, legacy: false }
  }
}

// `!==` short-circuits at the first differing byte, a timing oracle on the stored value. Comparing
// fixed-size digests removes it: timingSafeEqual reads both buffers to the end, and the digests give
// it the equal length it requires (an unequal length makes it throw, an oracle of its own).
function sameSecret(a: string, b: string): boolean {
  const da = createHash('sha256').update(a, 'utf8').digest()
  const db = createHash('sha256').update(b, 'utf8').digest()
  return timingSafeEqual(da, db)
}

function parseHash(stored: string): { params: ScryptParams; salt: Buffer; key: Buffer } | null {
  const parts = stored.split('$')
  if (parts.length !== 6) return null
  const [, n, r, p, salt, key] = parts
  const params = { N: Number(n), r: Number(r), p: Number(p) }
  const isPowerOfTwo =
    Number.isInteger(params.N) && params.N > 1 && (params.N & (params.N - 1)) === 0
  if (!isPowerOfTwo || params.N > MAX_N) return null
  if (!Number.isInteger(params.r) || params.r < 1 || params.r > MAX_R) return null
  if (!Number.isInteger(params.p) || params.p < 1 || params.p > MAX_P) return null
  const saltBuf = Buffer.from(salt, 'base64')
  const keyBuf = Buffer.from(key, 'base64')
  if (saltBuf.length === 0 || keyBuf.length < 16) return null
  return { params, salt: saltBuf, key: keyBuf }
}
