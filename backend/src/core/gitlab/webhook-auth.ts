import { timingSafeEqual } from 'node:crypto'

// Constant-time verification of a GitLab webhook's `X-Gitlab-Token` shared secret against the value
// configured server-side. GitLab attaches the secret token verbatim on every delivery; we compare it
// without leaking a timing oracle. Deny-by-default: an unset/empty configured secret (the feature is
// off, or misconfigured) or a missing/empty header rejects — an unauthenticated trigger is never
// honoured. Length is guarded before `timingSafeEqual` (which throws on unequal-length buffers); the
// length of a high-entropy secret is not a useful oracle.
export function verifyGitlabWebhookToken(
  expected: string | undefined,
  provided: string | undefined,
): boolean {
  if (!expected || !provided) {
    return false
  }
  const e = Buffer.from(expected)
  const p = Buffer.from(provided)
  if (e.length !== p.length) {
    return false
  }
  return timingSafeEqual(e, p)
}
