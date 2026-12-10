import { parseProjectWikis } from '../docs/agent/doc-agent.options'
import type { DeprecatedGitLabBaseUrlKey } from '../gitlab/gitlab-base-url'
import { parseProjectEntries, parseProjectSettings } from '../kb/gitlab-kb-config-parsers'
import { parseConfiguredLang } from '../kb/language'
import { httpOrigin } from '../secrets/http-origin'
import { parsePositiveEnv } from '../util/env-number'
import { parseRepoTemplate } from '../gitlab/repo-template'
import { assertNoPrefixClash } from '../../relay/internal/internal-config'
import { parseJiraProjectKeys } from '../../relay/jira/jira-config'

export type SettingGroup = 'gitlab' | 'erpnext' | 'tickets' | 'agents'

export interface SettingSpec {
  group: SettingGroup
  secret: boolean
  label: string
  /** An error message, or undefined when the value is valid. */
  validate?: (v: string) => string | undefined
  /**
   * A secret sent to a host: every destination it is sent to. A destination is read the way its
   * consumer reads it: the first of its keys that is set names the URL (an env-only deprecated key
   * included). Absent: the value is never sent anywhere (a webhook secret is only received).
   */
  boundBy?: readonly Destination[]
}

type Destination = readonly string[]

type Validator = (v: string) => string | undefined

// Validators reuse the boot parsers; one that throws is caught and its message returned.
const attempt =
  (parse: (v: string) => unknown): Validator =>
  (v) => {
    try {
      parse(v)
      return undefined
    } catch (e) {
      return e instanceof Error ? e.message : 'invalid value'
    }
  }

// `scheme://userinfo@`: a URL carrying credentials (user:password@ or token@). A setting that is not
// a secret is shown in clear on the page, so such a URL is refused on save and masked on display.
// The userinfo ends at the LAST '@' before the path/query/fragment (WHATWG), so 'p@ss@host' is masked whole.
const USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#]*@/gi

export function maskUserinfo(v: string): string {
  return v.replace(USERINFO, '$1***@')
}

const noUserinfo =
  (name: string, next?: Validator): Validator =>
  (v) =>
    maskUserinfo(v) !== v
      ? `${name} must not carry credentials in the URL (user:password@ or token@); ` +
        'set the token in its own setting'
      : next?.(v)

const url = (name: string): Validator =>
  noUserinfo(name, (v) => (httpOrigin(v) === undefined ? 'must be an http(s) URL' : undefined))
const positive: Validator = (v) =>
  parsePositiveEnv(v, undefined) === undefined ? 'must be a number greater than zero' : undefined
const flag: Validator = (v) => (v === 'true' || v === 'false' ? undefined : 'must be true or false')
const jiraProjectKeys: Validator = attempt((v) => assertNoPrefixClash(parseJiraProjectKeys(v)))
const lang = (name: string): Validator => attempt((v) => parseConfiguredLang(v, name))
const projectList: Validator = attempt((v) =>
  parseProjectEntries(
    v
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean),
  ),
)
// The "project is not listed" cross-check needs KB_GITLAB_PROJECTS; it stays a boot-time check.
const projectSettings: Validator = attempt((v) => {
  let projects: string[] = []
  try {
    const parsed: unknown = JSON.parse(v)
    if (parsed !== null && typeof parsed === 'object') projects = Object.keys(parsed)
  } catch {
    // parseProjectSettings reports the malformed JSON itself
  }
  parseProjectSettings(v, projects)
})

// Every secret key: one line of printable ASCII without spaces. A pasted token with an inner space
// or a line break would otherwise be stored, and every call then fails on an invalid header. The
// message names the key only, never the value.
const token =
  (name: string): Validator =>
  (v) =>
    /^[\x21-\x7e]+$/.test(v)
      ? undefined
      : `${name} must be one line of printable characters without spaces`

type Entry = readonly [label: string, validate?: Validator]

const ENTRIES = {
  GITLAB_BASE_URL: ['GitLab base URL', url('GITLAB_BASE_URL')],
  GITLAB_TOKEN: ['GitLab token'],
  GITLAB_REVIEW_TOKEN: ['GitLab review token'],
  GITLAB_GROUP: ['GitLab group'],
  GITLAB_KPI_SINCE_DAYS: ['KPI look-back (days)', positive],
  GITLAB_KPI_KW: ['KPI calendar week', positive],
  WORKFLOW_GITLAB_TOKEN: ['Workflow GitLab token'],
  WORKFLOW_GITLAB_MERGE_TIMEOUT_MS: ['Workflow merge timeout (ms)', positive],
  WORKFLOW_REPOS: ['Workflow repositories'],
  WORKFLOW_MULTI_REPO: ['Workflow multi-repository tickets (on/off)'],
  WORKFLOW_WEBHOOK_SECRET: ['Workflow webhook secret'],
  HARNESS_GITLAB_WRITE_TOKEN: ['Harness GitLab write token'],
  HARNESS_REPO_READ_TOKEN: ['Harness repository read token'],
  HARNESS_REPO_URL_TEMPLATE: [
    'Harness repository URL template',
    noUserinfo('HARNESS_REPO_URL_TEMPLATE', attempt(parseRepoTemplate)),
  ],
  HARNESS_KNOWLEDGE_PLUGIN_REPO: ['Harness knowledge plugin repository'],
  HARNESS_CONFIG_GITLAB_TOKEN: ['Harness config read token'],
  HARNESS_CONFIG_GITLAB_WRITE_TOKEN: ['Harness config write token'],
  HARNESS_CONFIG_REPO: ['Harness config repository'],
  HARNESS_CONFIG_REF: ['Harness config ref'],
  HARNESS_CONFIG_PROFILES_PATH: ['Harness config profiles path'],
  HARNESS_CONFIG_GUARDRAILS_PATH: ['Harness config guardrails path'],
  LADDER_GITLAB_TOKEN: ['Ladder GitLab token'],
  LADDER_GITLAB_PROJECT: ['Ladder GitLab project'],
  LADDER_GITLAB_BRANCH: ['Ladder GitLab branch'],
  KB_GITLAB_TOKEN: ['KB GitLab token'],
  KB_GITLAB_PROJECTS: ['KB GitLab projects', projectList],
  KB_GITLAB_PROJECT: ['KB GitLab project (single)', projectList],
  KB_GITLAB_BRANCH: ['KB GitLab branch'],
  KB_GITLAB_PROJECT_SETTINGS: ['KB GitLab project settings', projectSettings],
  KB_GITLAB_LANG: ['KB GitLab language', lang('KB_GITLAB_LANG')],
  KB_GITLAB_INGEST_PATHS: ['KB GitLab ingest paths'],
  KB_GITLAB_EXCLUDE_PATHS: ['KB GitLab exclude paths'],
  KB_GITLAB_WIKIS: ['KB GitLab wikis'],
  KB_WIKI_WEBHOOK_SECRET: ['KB wiki webhook secret'],
  KB_WIKI_BASE_URL: ['KB wiki base URL', url('KB_WIKI_BASE_URL')],
  KB_WIKI_BRANCH: ['KB wiki branch'],
  KB_WIKI_READ_TOKEN: ['KB wiki read token'],
  KB_WIKI_WRITE_TOKEN: ['KB wiki write token'],
  KB_WRITE_GENERAL_WIKI: ['KB general wiki'],
  KB_PROJECT_WIKIS: ['KB project wikis', attempt(parseProjectWikis)],
  MR_REVIEW_OCR_CLONE_BASE_URL: ['MR review clone base URL', url('MR_REVIEW_OCR_CLONE_BASE_URL')],
  MR_REVIEW_WEBHOOK_SECRET: ['MR review webhook secret'],
  ERPNEXT_BASE_URL: ['ERPNext base URL', url('ERPNEXT_BASE_URL')],
  ERPNEXT_API_KEY: ['ERPNext API key (global)'],
  ERPNEXT_API_SECRET: ['ERPNext API secret (global)'],
  KB_ERPNEXT_BASE_URL: ['KB ERPNext base URL', url('KB_ERPNEXT_BASE_URL')],
  KB_ERPNEXT_API_KEY: ['KB ERPNext API key'],
  KB_ERPNEXT_API_SECRET: ['KB ERPNext API secret'],
  KB_ERPNEXT_LANG: ['KB ERPNext language', lang('KB_ERPNEXT_LANG')],
  WORKFLOW_ERPNEXT_WEBHOOK_SECRET: ['Workflow ERPNext webhook secret'],
  GITLAB_OAUTH_CLIENT_ID: ['GitLab OAuth client ID'],
  GITLAB_OAUTH_CLIENT_SECRET: ['GitLab OAuth client secret'],
  ERPNEXT_OAUTH_CLIENT_ID: ['ERPNext OAuth client ID'],
  ERPNEXT_OAUTH_CLIENT_SECRET: ['ERPNext OAuth client secret'],
  // Ticket sources beside ERPNext. Each person's Jira API token is bound to JIRA_BASE_URL's host by
  // ConnectorAccess, so a page change of the URL cannot send stored tokens elsewhere.
  JIRA_BASE_URL: ['Jira base URL', url('JIRA_BASE_URL')],
  JIRA_PROJECT_KEYS: ['Jira project keys (comma-separated)', jiraProjectKeys],
  JIRA_FIELD_REPO: ['Jira repository field id'],
  JIRA_FIELD_REQUIREMENT_REF: ['Jira requirement reference field id'],
  JIRA_FIELD_DIRECTION: ['Jira direction field id'],
  // The workbench project and its version line (design record 2026-11-04, §5.1).
  JIRA_FIELD_PROJECT: ['Jira workbench project field id'],
  JIRA_FIELD_LINE: ['Jira version line field id'],
  INTERNAL_TICKETS_ENABLED: ['Built-in tickets (true/false)', flag],
  // The advisors (backend/src/advisors/capabilities/capabilities.ts): the master switch and one key
  // per BUILT capability, each labelled with its permission and credential. A capability that is not
  // built has no key here, so it can never be saved "on". `ADVISORS_HARD_OFF` is env-only.
  ADVISOR_TICKET_INVESTIGATOR_ENABLED: ['Ticket investigator (true/false)', flag],
  ADVISOR_CAP_C1: [
    "C1 ticket activity · read ticket, thread and activity · the starter's tracker credential",
    flag,
  ],
  ADVISOR_CAP_C3: [
    "C3 history · ticket search and git history · the starter's tracker credential, HARNESS_REPO_READ_TOKEN",
    flag,
  ],
  ADVISOR_CAP_C4: [
    'C4 code · read code at the pinned sha · HARNESS_REPO_READ_TOKEN (read-only mirror)',
    flag,
  ],
  ADVISOR_CAP_C5: [
    'C5 product pack and KB · ungoverned KB sources only · KB read as MCP_SERVICE_USERNAME',
    flag,
  ],
  ADVISOR_CAP_C7: ['C7 behaviour gaps · output only · no credential', flag],
  ADVISOR_CAP_C8: ['C8 sizing and split · output only · no credential', flag],
  ADVISOR_CAP_C9: [
    "C9 verdict checks · deterministic checks (off needs the developer's word) · no credential",
    flag,
  ],
  ADVISOR_CAP_C10: [
    'C10 probes and questions · output and panel answers · no credential (stored in the workbench)',
    flag,
  ],
  ADVISOR_ENV_INVESTIGATOR_ENABLED: ['Environment investigator (true/false)', flag],
  ADVISOR_CAP_E1: [
    "E1 access check · layer 1 for the starter · the starter's own credentials",
    flag,
  ],
  ADVISOR_CAP_E2: [
    "E2 ERPNext read · read-only lookups and the starter's own User · the starter's ERPNext credential",
    flag,
  ],
  ADVISOR_CAP_E3: ['E3 diagnostics · run every component check · Admin only', flag],
  ADVISOR_CAP_E4: ['E4 configuration · named setting keys, secrets masked · Admin only', flag],
  ADVISOR_CAP_E5: ['E5 reachability · outcome class of a configured component · Admin only', flag],
  ADVISOR_CAP_E6: [
    'E6 logs · warn and above, 24 h, redacted · Admin only, needs VictoriaLogs',
    flag,
  ],
} as const satisfies Record<string, Entry>

// Where each secret is sent, checked against its consumers. `resolveGitLabBaseUrl(env, legacy)`
// prefers GITLAB_BASE_URL and falls back to the caller's deprecated key.
const GITLAB: Destination = ['GITLAB_BASE_URL']
const gitlab = (legacy: DeprecatedGitLabBaseUrlKey): Destination => ['GITLAB_BASE_URL', legacy]
const ERPNEXT_KB: Destination = ['KB_ERPNEXT_BASE_URL', 'ERPNEXT_BASE_URL']
const BOUND_BY: Partial<Record<keyof typeof ENTRIES, readonly Destination[]>> = {
  // mr-review's GitLab port and the settings lookups; the OCR clone (`ocr-config.ts`) uses
  // MR_REVIEW_OCR_CLONE_BASE_URL when it is set.
  GITLAB_TOKEN: [GITLAB, ['MR_REVIEW_OCR_CLONE_BASE_URL']],
  GITLAB_REVIEW_TOKEN: [GITLAB],
  WORKFLOW_GITLAB_TOKEN: [gitlab('WORKFLOW_GITLAB_BASE_URL')],
  // The publish adapter, and the workflow port's CI lint (`real-gitlab-workflow.port.ts`).
  HARNESS_GITLAB_WRITE_TOKEN: [
    gitlab('HARNESS_GITLAB_BASE_URL'),
    gitlab('WORKFLOW_GITLAB_BASE_URL'),
  ],
  // The .harness.yml and merge-readiness readers, and the attempt Pods' clone credential, whose
  // forge is the origin of the repository URL template (`clone-credential.ts`).
  HARNESS_REPO_READ_TOKEN: [gitlab('HARNESS_GITLAB_BASE_URL'), ['HARNESS_REPO_URL_TEMPLATE']],
  HARNESS_CONFIG_GITLAB_TOKEN: [gitlab('HARNESS_CONFIG_GITLAB_BASE_URL')],
  HARNESS_CONFIG_GITLAB_WRITE_TOKEN: [gitlab('HARNESS_CONFIG_GITLAB_BASE_URL')],
  LADDER_GITLAB_TOKEN: [gitlab('LADDER_GITLAB_BASE_URL')],
  KB_GITLAB_TOKEN: [gitlab('KB_GITLAB_BASE_URL')],
  // The wiki workspace and writer clone `<KB_WIKI_BASE_URL>/<wiki>.wiki.git`.
  KB_WIKI_READ_TOKEN: [['KB_WIKI_BASE_URL']],
  KB_WIKI_WRITE_TOKEN: [['KB_WIKI_BASE_URL']],
  // The relay's fallback credential; the KB reader borrows it only for that same host.
  ERPNEXT_API_KEY: [['ERPNEXT_BASE_URL']],
  ERPNEXT_API_SECRET: [['ERPNEXT_BASE_URL']],
  KB_ERPNEXT_API_KEY: [ERPNEXT_KB],
  KB_ERPNEXT_API_SECRET: [ERPNEXT_KB],
  GITLAB_OAUTH_CLIENT_SECRET: [GITLAB],
  ERPNEXT_OAUTH_CLIENT_SECRET: [['ERPNEXT_BASE_URL']],
}

function groupOf(key: string): SettingGroup {
  if (key.startsWith('ADVISOR_')) return 'agents'
  if (key.startsWith('JIRA_') || key === 'INTERNAL_TICKETS_ENABLED') return 'tickets'
  return key.includes('ERPNEXT') ? 'erpnext' : 'gitlab'
}

export const SETTING_KEYS: readonly (keyof typeof ENTRIES)[] = Object.freeze(
  Object.keys(ENTRIES) as (keyof typeof ENTRIES)[],
)
export type SettingKey = (typeof SETTING_KEYS)[number]

export const CATALOGUE: Readonly<Record<SettingKey, SettingSpec>> = Object.freeze(
  Object.fromEntries(
    Object.entries(ENTRIES as Record<string, Entry>).map(([key, [label, validate]]) => {
      const secret = /_(TOKEN|SECRET|API_KEY)$/.test(key)
      const check = validate ?? (secret ? token(key) : undefined)
      return [
        key,
        {
          group: groupOf(key),
          secret,
          label,
          ...(check ? { validate: check } : {}),
          ...(Object.hasOwn(BOUND_BY, key)
            ? { boundBy: BOUND_BY[key as keyof typeof ENTRIES] }
            : {}),
        } satisfies SettingSpec,
      ]
    }),
  ),
) as Record<SettingKey, SettingSpec>

export function isSettingKey(k: string): k is SettingKey {
  return Object.hasOwn(CATALOGUE, k)
}
