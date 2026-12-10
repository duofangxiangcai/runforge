// The one place that resolves the GitLab base URL from the environment. `GITLAB_BASE_URL` is the
// canonical key; the five per-feature keys that used to carry the same URL are read only as
// fallbacks, and each use logs a one-time deprecation warning so a running deployment keeps working
// while its configuration is moved over. See docs/superpowers/specs/2026-10-08-gitlab-http-client-design.md.

import { Logger } from '@nestjs/common'
import { stripTrailingSlashes } from '../util/trailing-slash'

export const GITLAB_BASE_URL_KEY = 'GITLAB_BASE_URL'

// Deprecated keys, one per feature that used to be configured on its own.
export const DEPRECATED_GITLAB_BASE_URL_KEYS = [
  'KB_GITLAB_BASE_URL',
  'WORKFLOW_GITLAB_BASE_URL',
  'HARNESS_GITLAB_BASE_URL',
  'HARNESS_CONFIG_GITLAB_BASE_URL',
  'LADDER_GITLAB_BASE_URL',
] as const

export type DeprecatedGitLabBaseUrlKey = (typeof DEPRECATED_GITLAB_BASE_URL_KEYS)[number]

const logger = new Logger('GitLabBaseUrl')
const warned = new Set<string>()

// Test seam: the warning is once per process, so a spec that asserts it starts from a clean slate.
/** @public test-support: imported by gitlab-base-url.spec.ts */
export function resetGitLabBaseUrlWarnings(): void {
  warned.clear()
}

function warnOnce(id: string, message: string): void {
  if (warned.has(id)) return
  warned.add(id)
  logger.warn(message)
}

// Trim whitespace and trailing slashes; an empty or blank value is "not set".
export function normalizeGitLabBaseUrl(raw: string | undefined | null): string | undefined {
  // A base URL that already ends in /api/v4 would double the path (`/api/v4/api/v4/...`): strip it.
  const value = stripTrailingSlashes(stripTrailingSlashes(raw?.trim())?.replace(/\/api\/v4$/i, ''))
  return value || undefined
}

// `GITLAB_BASE_URL` wins. When it is unset, `legacyKey` (the caller's own deprecated key, if it has
// one) is used as a fallback and a deprecation warning is logged once. When both are set and differ,
// the canonical value wins and the disagreement is logged once, so nobody is left guessing which one
// took effect. Returns undefined when neither is set.
export function resolveGitLabBaseUrl(
  env: Record<string, string | undefined>,
  legacyKey?: DeprecatedGitLabBaseUrlKey,
): string | undefined {
  const canonical = normalizeGitLabBaseUrl(env[GITLAB_BASE_URL_KEY])
  const legacy = legacyKey ? normalizeGitLabBaseUrl(env[legacyKey]) : undefined
  if (canonical) {
    if (legacyKey && legacy && legacy !== canonical) {
      warnOnce(
        `conflict:${legacyKey}`,
        `${legacyKey} is deprecated and differs from ${GITLAB_BASE_URL_KEY}; using ${GITLAB_BASE_URL_KEY}. Remove ${legacyKey}.`,
      )
    }
    return canonical
  }
  if (legacyKey && legacy) {
    warnOnce(
      `fallback:${legacyKey}`,
      `${legacyKey} is deprecated; set ${GITLAB_BASE_URL_KEY} instead. Falling back to ${legacyKey} for now.`,
    )
    return legacy
  }
  return undefined
}
