/**
 * Remove every trailing `/` from a URL or path. The one implementation of what used to be
 * `.replace(/\/+$/, '')`, written out as a scan from the end.
 *
 * The result is identical to that regex for every input. The scan matters because the regex is
 * quadratic on a string with a long run of slashes in the middle (each start position re-scans the
 * run before failing at the end anchor), and callers hand it user-supplied repository URLs.
 *
 * `undefined` passes through, so an optional environment value can be normalised without a guard.
 * Nothing else is touched: no trimming, no `.git` or `/api/v4` handling (see `normalizeGitLabBaseUrl`
 * for the GitLab-specific rule), and a string of only slashes becomes `''`.
 */
export function stripTrailingSlashes(value: string): string
export function stripTrailingSlashes(value: string | undefined): string | undefined
export function stripTrailingSlashes(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  let end = value.length
  while (end > 0 && value.codePointAt(end - 1) === 47) end--
  return end === value.length ? value : value.slice(0, end)
}

/**
 * A configured base URL to build links on, without its trailing slashes; null when nothing (or only
 * slashes) is configured, so a link builder answers "no link" rather than a relative one.
 */
export function linkBase(value: string | undefined): string | null {
  const trimmed = stripTrailingSlashes(value) ?? ''
  return trimmed === '' ? null : trimmed
}
