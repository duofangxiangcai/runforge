// Pure KB_GITLAB_PROJECTS / KB_GITLAB_PROJECT_SETTINGS parsers, kept free of the reader's module graph
// so the integration settings catalogue can validate with them. Moved out of gitlab-source-reader.ts
// unchanged; the reader imports them from here.
import type { ContractLang } from './kb-read'
import { parseConfiguredLang } from './language'
import { isRecord } from '../util/is-record'

// One project's own branch and language. Its own path declaration is not here: it is written as
// `project=path` entries in KB_GITLAB_INGEST_PATHS / KB_GITLAB_EXCLUDE_PATHS (`projectDeclarations`),
// one format for one decision.
export interface GitLabProjectSettings {
  branch?: string
  lang?: ContractLang
}

// The entries of KB_GITLAB_PROJECTS (already split, trimmed and non-empty): `project[@branch]`.
export function parseProjectEntries(entries: readonly string[]): {
  projects: string[]
  settings: Record<string, GitLabProjectSettings>
} {
  const projects: string[] = []
  const settings: Record<string, GitLabProjectSettings> = {}
  for (const entry of entries) {
    const at = entry.indexOf('@')
    const project = (at === -1 ? entry : entry.slice(0, at)).trim()
    const branch = at === -1 ? undefined : entry.slice(at + 1).trim()
    if (!project || branch === '') {
      throw new Error(
        `KB_GITLAB_PROJECTS: "${entry}" is not a project path, optionally followed by @branch`,
      )
    }
    // Two entries for one project would ingest its documents twice under the same ids, and with two
    // branches the later listing would silently overwrite the earlier one on every refresh.
    if (projects.includes(project)) {
      throw new Error(`KB_GITLAB_PROJECTS: project "${project}" is listed twice`)
    }
    projects.push(project)
    if (branch !== undefined) {
      settings[project] = { branch }
    }
  }
  return { projects, settings }
}

const SETTINGS_KEY = 'KB_GITLAB_PROJECT_SETTINGS'
const SETTINGS_FIELDS = ['lang']
// Fields this variable carried before the path declaration moved to `project=path` entries.
const MOVED_FIELDS: ReadonlySet<string> = new Set(['ingestPaths', 'excludePaths'])

// KB_GITLAB_PROJECT_SETTINGS: a one-line JSON object keyed by project path, e.g. `{"group/kb":{"lang":
// "de"}}`, which pins that project's language. The branch is NOT a field here: it lives in the
// project list, so there is exactly one place to name it. Neither is a path declaration: that is a
// `project=path` entry in KB_GITLAB_INGEST_PATHS / KB_GITLAB_EXCLUDE_PATHS (`parseProjectDeclarations`).
//
// Everything that is not exactly this shape is refused at boot, naming the project and the field. An
// entry for a project that is not listed (a typo in the path) would otherwise pin nothing silently,
// and a path list here, the shape this variable had before, would be dropped while the operator
// believed it kept documents out; it is refused with the place it moved to.
export function parseProjectSettings(
  raw: string | undefined,
  projects: readonly string[],
): Record<string, GitLabProjectSettings> {
  if (raw === undefined || raw.trim() === '') {
    return {}
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (e) {
    throw new Error(`${SETTINGS_KEY} is not valid JSON: ${(e as Error).message}`)
  }
  if (!isRecord(parsed)) {
    throw new Error(`${SETTINGS_KEY} must be a JSON object keyed by project path`)
  }
  const out: Record<string, GitLabProjectSettings> = {}
  for (const [project, value] of Object.entries(parsed)) {
    out[project] = parseProjectSetting(project, value, projects)
  }
  return out
}

// One entry of KB_GITLAB_PROJECT_SETTINGS (`parseProjectSettings`), refused with its place named.
function parseProjectSetting(
  project: string,
  value: unknown,
  projects: readonly string[],
): GitLabProjectSettings {
  const where = `${SETTINGS_KEY}["${project}"]`
  if (!projects.includes(project)) {
    throw new Error(`${where} names a project that KB_GITLAB_PROJECTS does not list`)
  }
  if (!isRecord(value)) {
    throw new Error(`${where} must be an object with ${SETTINGS_FIELDS.join(' / ')}`)
  }
  const moved = Object.keys(value).filter((field) => MOVED_FIELDS.has(field))
  if (moved.length > 0) {
    throw new Error(
      `${where} has ${moved.join(', ')}; a project's path declaration is written as ` +
        `"${project}=<path>" entries in KB_GITLAB_INGEST_PATHS / KB_GITLAB_EXCLUDE_PATHS`,
    )
  }
  const unknown = Object.keys(value).filter((field) => !SETTINGS_FIELDS.includes(field))
  if (unknown.length > 0) {
    throw new Error(
      `${where} has unknown field(s) ${unknown.join(', ')}; allowed are ${SETTINGS_FIELDS.join(', ')}`,
    )
  }
  const own: GitLabProjectSettings = {}
  // A string or nothing. `String(value.lang)` used to accept `["de"]` as `de` and drop `""` as
  // unset, so a slip in the JSON pinned a language by accident or silently pinned none.
  if (value.lang !== undefined && (typeof value.lang !== 'string' || value.lang.trim() === '')) {
    throw new Error(`${where}.lang must be a non-empty language string such as "de"`)
  }
  const lang = parseConfiguredLang(value.lang, `${where}.lang`)
  if (lang !== undefined) {
    own.lang = lang
  }
  return own
}
