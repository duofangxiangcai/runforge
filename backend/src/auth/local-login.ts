// The password sign-in switch. On unless `LOCAL_LOGIN_ENABLED` is exactly `false`, so a dev box and
// every existing deployment keep working; production sets `false` and signs in through SSO only.
// Any other value fails at boot rather than being read either way: a typo must not leave password
// sign-in open on an instance that meant to close it.
export function localLoginEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.LOCAL_LOGIN_ENABLED?.trim()
  if (raw === undefined || raw === '' || raw === 'true') return true
  if (raw === 'false') return false
  throw new Error(`LOCAL_LOGIN_ENABLED must be "true" or "false", got "${raw}"`)
}
