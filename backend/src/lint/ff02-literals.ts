// FF-02: core components (engine/, visit/, runtime/, edges/) carry no station, workflow or pack
// plugin id literal; they branch on stationIndex flags, StationRole traits and declared fields only
// (ENG EI-7, Q-007). Run from backend/ with required env/DB: npx ts-node --transpile-only src/lint/ff02-literals.ts
// Exit 1 lists every hit as file:line literal.
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { load } from 'js-yaml'
import { walk } from './walk'

const SRC = join(__dirname, '..')
const CORE_DIRS = ['engine', 'visit', 'runtime', 'edges']
const WORKFLOWS = join(SRC, 'packs', 'workflows')

// Engine vocabulary that happens to equal a built-in station or workflow name. Each entry is a word the
// schema itself defines, never a reference to that station: failure class `config` (WFR FAILURE_CLASSES),
// escalate loop `author` (LA), Effect scope / outbox subject `plan` (WFR §5.8, ENG §8.8), history kind
// `release` (ENG §8.2), the `default` key of a resolved OnFail / OnAbsent (WFR §5.20), Run state
// `done` (ENG §8.1), MoveResult / Visit outcome `aborted` (ENG §2), and the Kubernetes object field
// `spec` (CAP Pod manifests).
const VOCABULARY = new Set([
  'config',
  'author',
  'plan',
  'release',
  'default',
  'done',
  'aborted',
  'spec',
])

// Plugin ids of a pack other than `core` (core/* are engine-generic plugins, PH §2.13).
const PACK_PLUGIN_ID =
  /^(?!core\/)[a-z][a-z0-9-]*\/(source|compiler|check|rule|composer|locator|effector|deriver)\/[a-z0-9][a-z0-9-]*$/

function forbiddenNames(): Map<string, string> {
  const names = new Map<string, string>()
  for (const f of readdirSync(WORKFLOWS).filter((n) => n.endsWith('.yaml'))) {
    const src = load(readFileSync(join(WORKFLOWS, f), 'utf8')) as {
      name: string
      stations: Array<{ id: string }>
    }
    names.set(src.name, `workflow name (${f})`)
    for (const s of src.stations ?? []) names.set(s.id, `station id (${f})`)
  }
  for (const v of VOCABULARY) names.delete(v)
  return names
}

// Strips comments, keeps line numbers (strings containing // are rare in this code; a URL literal stays
// intact because the string regex runs first on each line).
function literals(text: string): Array<{ line: number; value: string }> {
  const out: Array<{ line: number; value: string }> = []
  const noBlock = text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
  noBlock.split('\n').forEach((raw, i) => {
    const re = /'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\$]|\\.)*)`|(\/\/.*$)/g
    let m: RegExpExecArray | null
    while ((m = re.exec(raw))) {
      if (m[4] !== undefined) break // rest of line is a comment
      out.push({ line: i + 1, value: m[1] ?? m[2] ?? m[3] ?? '' })
    }
  })
  return out
}

function main(): void {
  const names = forbiddenNames()
  const hits: string[] = []
  for (const dir of CORE_DIRS) {
    for (const file of walk(join(SRC, dir))) {
      for (const { line, value } of literals(readFileSync(file, 'utf8'))) {
        const why = names.get(value) ?? (PACK_PLUGIN_ID.test(value) ? 'pack plugin id' : null)
        if (why) hits.push(`${relative(SRC, file)}:${line} '${value}' — ${why}`)
      }
    }
  }
  if (hits.length) {
    console.error(
      `FF-02: ${hits.length} station / workflow / plugin id literal(s) in core components:\n${hits.join('\n')}`,
    )
    process.exit(1)
  }
  console.log(
    `FF-02 OK: no station / workflow / pack plugin id literal in ${CORE_DIRS.join(', ')} (${names.size} names checked)`,
  )
}

main()
