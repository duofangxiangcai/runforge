import { globToRegExp } from '../../core/util/glob'

// STO §4 inv 3 (K-096, F-110): credential-shaped names are never stored and never exported. Matched
// on the basename, case-insensitive, at any directory depth. The refusal lists the name only.

export const DEFAULT_CREDENTIAL_PATTERNS = [
  'auth.json',
  '*credentials*',
  '.netrc',
  '.env*',
  '*.pem',
]

export function credentialMatcher(
  patterns: readonly string[] = DEFAULT_CREDENTIAL_PATTERNS,
): (path: string) => boolean {
  const res = patterns.map((p) => globToRegExp(p, 'i'))
  return (path) => {
    const base = path.split(/[\\/]/).pop() ?? path
    return res.some((r) => r.test(base))
  }
}

export const isCredentialShaped = credentialMatcher()
