import { workerProcessEnv } from './worker-env'

// Test-only helper for suites that assert the WHOLE environment a child process received.
//
// On Windows, libuv (`src/win/process.c`, `make_program_env`) adds a fixed set of variables to every
// child environment it builds from an explicit `env` option, copied from the parent, because
// Windows programs fail in odd ways without them (no SYSTEMROOT breaks Winsock, no TEMP breaks
// temp files). A spawner that hands its child an allowlist therefore cannot keep these out on
// Windows, and a spec that compares the child's keys against the allowlist sees them as leaks.
// Linux adds nothing, so there the helper changes nothing.
//
// Only exactly these names are tolerated, only on win32, only when the caller did not pass them
// itself, and only with the parent's own value: anything else in the child is still a leak. The
// parent is the worker's real environment, which libuv copies from, and not the copy of it jest
// hands a spec as `process.env`.
export const WIN32_REQUIRED_CHILD_ENV: readonly string[] = [
  'HOMEDRIVE',
  'HOMEPATH',
  'LOGONSERVER',
  'PATH',
  'SYSTEMDRIVE',
  'SYSTEMROOT',
  'TEMP',
  'USERDOMAIN',
  'USERNAME',
  'USERPROFILE',
  'WINDIR',
]

/**
 * `seen` (a child's environment as it reported it) without the variables the platform added on its
 * own to an explicit `given` env. Identity on every platform but win32.
 */
export function withoutPlatformChildEnv(
  seen: Readonly<Record<string, string | undefined>>,
  given: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Record<string, string | undefined> {
  if (platform !== 'win32') return { ...seen }
  const givenKeys = new Set(Object.keys(given).map((k) => k.toUpperCase()))
  const parent = workerProcessEnv()
  const out: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(seen)) {
    const name = key.toUpperCase()
    const added =
      WIN32_REQUIRED_CHILD_ENV.includes(name) && !givenKeys.has(name) && value === parent[name]
    if (!added) out[key] = value
  }
  return out
}
