import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

// AES-256-GCM seal/open for credential custody (DESIGN §3). The master key is a 32-byte buffer; each
// secret gets a fresh 12-byte IV and carries its GCM auth tag, so tampering with ciphertext, iv, or
// tag makes open() throw rather than return forged plaintext.
export interface SealedSecret {
  ciphertext: Buffer
  iv: Buffer
  authTag: Buffer
}

const ALGORITHM = 'aes-256-gcm'
const IV_BYTES = 12

// Decode a 64-hex-char master key into 32 bytes. Throws on anything malformed (fail closed — we never
// fall back to a weak or absent key).
export function parseMasterKey(hex: string, envName = 'TERMINAL_SECRET_KEY'): Buffer {
  const trimmed = (hex ?? '').trim()
  if (!/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    throw new Error(`${envName} must be 64 hex chars (32 bytes)`)
  }
  return Buffer.from(trimmed, 'hex')
}

// The same decode, for a key whose ABSENCE is a legitimate deployment state: the feature it guards
// is simply not switched on. Returns null for unset/blank and throws for anything present but
// malformed — collapsing those two would let a typo read as "not deployed", leaving a credential
// store that looks installed and quietly refuses every write.
export function parseOptionalMasterKey(hex: string | undefined, envName: string): Buffer | null {
  if (!hex?.trim()) return null
  return parseMasterKey(hex, envName)
}

// Associated Data binds a sealed blob to the ROW it belongs to. Without it the GCM tag proves only
// "this blob was produced with the master key" — and every credential row shares one master key — so
// anyone able to WRITE the credential table (SQL injection, a DBA, a restored backup, a buggy
// migration) can copy a victim's ciphertext/iv/auth_tag triple into a row whose `owner` column names
// themselves. The application-level ownership check then passes and open() hands back the victim's
// secret. Authenticating the row identity is what makes that copy fail.
//
// The AAD is NOT an optional parameter: a caller that omitted it would silently get the old unbound
// behaviour, so the binding would be unenforced by construction and the next call site would quietly
// reopen the hole. Required means TypeScript fails the build at every unconsidered call site.
const AAD_SCHEME = 'example.credential.v1'

// Scope tags, so a blob cannot travel between the two credential tables either.
export const AAD_SCOPE_TERMINAL = 'terminal_credential'
export const AAD_SCOPE_CONNECTOR = 'connector_credential'
export const AAD_SCOPE_AI_PROVIDER = 'ai_provider_credential'
export const AAD_SCOPE_INTEGRATION_SETTING = 'integration_setting'

// `aad_version` in both credential tables. 0 is every row written before the binding existed: it has
// no AAD and is read back on the legacy path. 1 is bound, and is what every new write records.
//
// ROLLING DEPLOY, one direction only. Old code reading a new database is fine: the column defaults
// to 0 and old code does not look at it. New code reading an old database is fine: version 0 rows
// take the legacy path. What is NOT fine is an OLD replica reading a row a NEW replica has already
// written -- it opens a version 1 blob with the two-argument `open()`, passes no AAD, and the tag
// check throws. So during a mixed-version window a credential written on a new pod fails to resolve
// on an old one. It heals by itself the moment the rollout finishes, and it cannot happen at all on
// a single replica, but whoever runs the rollout should know it is there.
export const AAD_VERSION_LEGACY = 0
export const AAD_VERSION_BOUND = 1

// Builds the AAD for one row. Every component is length-prefixed, because the parts are user-chosen
// values (owner names, authRefs, connector ids) and a separator appearing INSIDE a part would
// otherwise let two different rows produce the same AAD — owner `a:b` + authRef `c` colliding with
// owner `a` + authRef `b:c` is exactly the row-to-row movement the AAD is here to prevent. With the
// byte length in front, no part can impersonate a boundary.
export function credentialAad(scope: string, parts: string[]): string {
  return [AAD_SCHEME, scope, ...parts]
    .map((part) => `${Buffer.byteLength(part, 'utf8')}:${part}`)
    .join('|')
}

export function seal(plaintext: string, key: Buffer, aad: string): SealedSecret {
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv(ALGORITHM, key, iv)
  cipher.setAAD(Buffer.from(aad, 'utf8'))
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return { ciphertext, iv, authTag: cipher.getAuthTag() }
}

export function open(sealed: SealedSecret, key: Buffer, aad: string): string {
  return decrypt(sealed, key, Buffer.from(aad, 'utf8'))
}

// Read path for rows stored at `aad_version` 0, i.e. sealed before the binding existed. Those rows
// must keep opening — failing them would be a credential outage, not a migration — but the version
// column says which path to take, so this is never reached by guessing. Deliberately NOT a
// try-with-AAD-then-retry-without: that would turn every genuine tampering detection into a silent
// second attempt, which is the opposite of what a GCM tag is for.
export function openLegacyUnbound(sealed: SealedSecret, key: Buffer): string {
  return decrypt(sealed, key, null)
}

function decrypt(sealed: SealedSecret, key: Buffer, aad: Buffer | null): string {
  const decipher = createDecipheriv(ALGORITHM, key, sealed.iv)
  if (aad) decipher.setAAD(aad)
  decipher.setAuthTag(sealed.authTag)
  return Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]).toString('utf8')
}
