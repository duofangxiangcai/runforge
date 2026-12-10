import { createCipheriv, randomBytes } from 'node:crypto'
import type { SealedSecret } from '../crypto/aes-gcm'

// Test-only: reproduces the pre-AAD `seal()` so a suite can plant a row as it exists in a database
// written before credential blobs were bound to their row (`aad_version = 0`). Product code has no
// unbound seal on purpose — a new write must always bind — so this lives here rather than next to
// `seal`, where it would be an invitation to write an unbound blob.
export function sealLegacyUnbound(plaintext: string, key: Buffer): SealedSecret {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return { ciphertext, iv, authTag: cipher.getAuthTag() }
}
