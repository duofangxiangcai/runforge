import { CONTRACT_LANGS, type ContractLang } from './kb-read'
import { stripTrailingSlashes } from '../util/trailing-slash'

// The plugin-KB registry (design 2026-07-15 §2). A plugin-KB is a Claude-Code-plugin-style knowledge
// repo (pk today; reach-knowledge etc. later). One registration drives both route A (this reader,
// ingested into the unified index) and, in a later plan, route B (CLI mode). Env-driven so adding a KB
// is data, not code. `pluginId`/`researchAgent` are route-B fields carried here but unused by route A.
export interface PluginKb {
  id: string
  label: string
  repoPath: string
  contentRoots: string[]
  excludeDirs: string[]
  // The SAME union `toContractDoc` keys `body`/`translations` with, imported rather than re-spelled:
  // the failure this guards against is precisely a value that is one of these to `tsc` and none of
  // them at runtime.
  sourceLang: ContractLang
  urlBase?: string
  pluginId: string
  researchAgent?: string
  modes: Array<'ingested' | 'cli'>
}

const DEFAULT_CONTENT_ROOTS = ['projects', 'topics']
const DEFAULT_EXCLUDE_DIRS = ['plugin', 'tooling', 'scripts', 'init', '.claude-plugin']

// `KB_PLUGIN_KBS=pk,reach` lists enabled ids; each id X reads `KB_PLUGIN_KB_<X>_*`. A KB with no REPO
// is dropped (unconfigured), mirroring parseErpNextKbConfig returning null.
export function parsePluginKbConfigs(get: (key: string) => string | undefined): PluginKb[] {
  const configs: PluginKb[] = []
  for (const id of splitList(get('KB_PLUGIN_KBS'))) {
    const cfg = parseOne(id, get)
    if (cfg) {
      configs.push(cfg)
    }
  }
  return configs
}

function parseOne(id: string, get: (key: string) => string | undefined): PluginKb | null {
  const key = (suffix: string): string => `KB_PLUGIN_KB_${envKey(id)}_${suffix}`
  const repoPath = get(key('REPO'))?.trim()
  if (!repoPath) {
    return null
  }
  return {
    id,
    label: get(key('LABEL'))?.trim() || id,
    repoPath: stripTrailingSlashes(repoPath),
    contentRoots: splitListOr(get(key('CONTENT_ROOTS')), DEFAULT_CONTENT_ROOTS),
    excludeDirs: splitListOr(get(key('EXCLUDE_DIRS')), DEFAULT_EXCLUDE_DIRS),
    sourceLang: parseLang(key('LANG'), get),
    urlBase: get(key('URL_BASE'))?.trim() || undefined,
    pluginId: get(key('PLUGIN_ID'))?.trim() || id,
    researchAgent: get(key('RESEARCH_AGENT'))?.trim() || undefined,
    modes: ['ingested', 'cli'],
  }
}

// Validated, never cast — mirroring how parseDocsSources checks its `kind` and `username`.
//
// A bare `as ContractLang` made every string a valid language: `LANG='german; DROP'` reached
// `sourceLang` intact, and `source_lang` is plain `text` with no CHECK constraint, so it persisted and
// round-tripped. `toContractDoc` then emitted `body: { 'german; DROP': … }` — a
// `Partial<Record<ContractLang, string>>` holding a key outside the union — and every consumer reading
// `body.de|en|zh` got `undefined` while `tsc` insisted the field was there. One typo renders that
// plugin-KB's whole corpus blank in the reader while search happily keeps returning it.
//
// Throws rather than falling back to the default: a wrong language is a silent mis-rendering that
// nobody traces back to an env var, and this parse runs once at boot where the stack trace names the
// exact key. Absent is still absent — only a value that was actually written is judged, and a written
// blank counts as written (it is a typo far more often than it is "please use the default").
function parseLang(envName: string, get: (key: string) => string | undefined): ContractLang {
  const raw = get(envName)
  if (raw === undefined) {
    return 'de'
  }
  const lang = raw.trim()
  if (!(CONTRACT_LANGS as readonly string[]).includes(lang)) {
    throw new Error(`${envName}: must be one of ${CONTRACT_LANGS.join(' | ')} (got "${lang}")`)
  }
  return lang as ContractLang
}

function envKey(id: string): string {
  return id.toUpperCase().replace(/[^A-Z0-9]+/g, '_')
}

function splitList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

function splitListOr(value: string | undefined, fallback: string[]): string[] {
  const list = splitList(value)
  return list.length ? list : fallback
}
