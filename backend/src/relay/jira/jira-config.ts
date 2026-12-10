import { stripTrailingSlashes } from '../../core/util/trailing-slash'
import { assertNoPrefixClash } from '../internal/internal-config'

// Custom-field ids differ per Jira site (`customfield_10066`, …), so they are configuration. '' = the
// field is not configured: the value is neither read from nor written to Jira.
export interface JiraFieldIds {
  repo: string
  requirementRef: string
  direction: string
  // The workbench project key and its version line (design record 2026-11-04, §5.1): plain text
  // fields beside the repository field.
  project: string
  line: string
}

export interface JiraConfig {
  baseUrl: string
  // Upper-case project keys whose tickets belong to Jira. The first one is where new tickets go.
  projectKeys: string[]
  defaultProject: string
  fields: JiraFieldIds
}

// Injection token for the parsed config (bound in RelayModule); null = Jira is not configured.
export const JIRA_CONFIG = Symbol('JIRA_CONFIG')

const PROJECT_KEY = /^[A-Z][A-Z0-9_]+$/

// The upper-cased keys of a JIRA_PROJECT_KEYS value. Each key goes into JQL as written and decides
// which ids are Jira's, so a malformed one throws here rather than failing a query.
export function parseJiraProjectKeys(raw: string): string[] {
  const projectKeys = raw
    .split(',')
    .map((k) => k.trim().toUpperCase())
    .filter((k) => k !== '')
  const bad = projectKeys.find((k) => !PROJECT_KEY.test(k))
  if (bad !== undefined) {
    throw new Error(`JIRA_PROJECT_KEYS entry "${bad}" is not a Jira project key (${PROJECT_KEY})`)
  }
  return projectKeys
}

// Null unless both the base URL and at least one project key are set: a half-configured Jira is
// treated as absent rather than failing at the first request.
export function readJiraConfig(env: NodeJS.ProcessEnv): JiraConfig | null {
  const baseUrl = stripTrailingSlashes((env.JIRA_BASE_URL ?? '').trim())
  if (baseUrl === '') return null
  const projectKeys = parseJiraProjectKeys(env.JIRA_PROJECT_KEYS ?? '')
  if (projectKeys.length === 0) return null
  assertNoPrefixClash(projectKeys)
  return {
    baseUrl,
    projectKeys,
    defaultProject: projectKeys[0],
    fields: {
      repo: (env.JIRA_FIELD_REPO ?? '').trim(),
      requirementRef: (env.JIRA_FIELD_REQUIREMENT_REF ?? '').trim(),
      direction: (env.JIRA_FIELD_DIRECTION ?? '').trim(),
      project: (env.JIRA_FIELD_PROJECT ?? '').trim(),
      line: (env.JIRA_FIELD_LINE ?? '').trim(),
    },
  }
}

// readJiraConfig for a reader that must not fail on a malformed environment value (the page refuses
// one; the environment can still hold it): such a Jira counts as not configured, as it does in
// RelayModule, whose reloadable reports the reason.
export function readJiraConfigOrNull(env: NodeJS.ProcessEnv): JiraConfig | null {
  try {
    return readJiraConfig(env)
  } catch {
    return null
  }
}

// The source of a ticket is decided by its id: `<KEY>-<number>` with a configured, upper-case key.
// Anything else (an ERPNext numeric id, a key nobody configured) stays on the ERPNext path.
export function isJiraTicketId(cfg: JiraConfig | null, id: string): boolean {
  if (!cfg) return false
  const m = /^([A-Z][A-Z0-9_]*)-\d+$/.exec(id)
  return m !== null && cfg.projectKeys.includes(m[1])
}
