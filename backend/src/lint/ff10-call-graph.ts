// FF-10: the component call graph is acyclic, every edge is one the design draws (integration §3.1),
// and only HAC, SWP and VEX import ENG (the Run write path, ENG EI-1/EI-17). Edges are value imports
// between component directories; `import type` / `export type` are not calls and are skipped.
// Run from backend/ with required env/DB: npx ts-node --transpile-only src/lint/ff10-call-graph.ts   (exit 1 on a violation)
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { walk } from './walk'

const SRC = join(__dirname, '..')

// Directory prefix (under src/) -> component. engine/shell and core/ are infrastructure, not components.
const COMPONENTS: Array<[string, string]> = [
  ['engine/wfr', 'WFR'],
  ['engine/eng', 'ENG'],
  ['engine/la', 'LA'],
  ['engine/swp', 'SWP'],
  ['engine/hac', 'HAC'],
  ['visit/vex', 'VEX'],
  ['visit/jdg', 'JDG'],
  ['visit/ph', 'PH'],
  ['runtime/cap', 'CAP'],
  ['runtime/agt', 'AGT'],
  ['runtime/mgw', 'MGW'],
  ['runner/rnr', 'RNR'],
  ['edges/ext/ports', 'PORTS'],
  ['edges/ext/drain', 'DRAIN'],
  ['edges/sto', 'STO'],
  ['edges/hlt', 'HLT'],
  ['edges/cio', 'CIO'],
  ['edges/sat', 'SAT'],
  ['packs/pkd', 'PKD'],
  ['packs/pkt', 'PKT'],
]

// integration §3.1 final synchronous edges.
const ALLOWED: Record<string, string[]> = {
  HAC: ['VEX', 'SWP', 'ENG', 'SAT', 'WFR', 'DRAIN', 'CAP', 'PH', 'MGW', 'STO', 'PORTS', 'HLT'],
  // VEX -> RNR: the AttemptSpec / result.json contract and the runner-endpoint handler port (integration V9, R11).
  VEX: ['ENG', 'WFR', 'AGT', 'JDG', 'CAP', 'PH', 'MGW', 'STO', 'PORTS', 'LA', 'HLT', 'RNR'],
  SWP: ['ENG', 'WFR', 'PH', 'PORTS', 'LA', 'HLT'],
  ENG: ['WFR', 'PH', 'STO', 'LA', 'HLT'],
  SAT: ['AGT', 'JDG', 'CAP', 'PH', 'MGW', 'STO', 'PORTS', 'HLT'],
  // WFR -> LA: the 00 §11 Counter defaults table (DEFAULT_COUNTERS) is data with one owner, not a call.
  WFR: ['AGT', 'PH', 'PORTS', 'HLT', 'LA'],
  AGT: ['CAP', 'MGW', 'HLT'],
  DRAIN: ['PH', 'PORTS', 'HLT'],
  JDG: ['PH', 'MGW', 'STO', 'HLT'],
  CAP: ['MGW', 'PORTS', 'HLT', 'STO'], // STO: the log tail kept before a Workspace is destroyed (CAP §2 release, K-093)
  CIO: ['PORTS', 'HLT'],
  PH: ['PORTS', 'HLT'],
  MGW: ['PORTS', 'LA', 'HLT'],
  STO: ['HLT'],
  PORTS: ['HLT'],
  // RNR makes no component *calls* (it is a :3002 client); these are its in-bundle libraries (RNR §6: AGT
  // adapter modules, MGW countUsage, STO's credential patterns) and its backend endpoints' guard (MGW
  // verifyScopedToken, integration R12), alert (HLT, VEX §9.13) and STO's verifier binding.
  RNR: ['AGT', 'MGW', 'STO', 'HLT'],
  LA: [],
  HLT: [],
  PKD: ['PH'],
  PKT: ['PH'],
}
const ENG_CALLERS = new Set(['HAC', 'SWP', 'VEX'])

function componentOf(file: string): string | null {
  const rel = relative(SRC, file).split('\\').join('/')
  for (const [prefix, c] of COMPONENTS) if (rel === prefix || rel.startsWith(`${prefix}/`)) return c
  return null
}

function resolveImport(from: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null
  const base = resolve(dirname(from), spec)
  for (const c of [base, `${base}.ts`, join(base, 'index.ts')])
    if (existsSync(c) && statSync(c).isFile()) return c
  return base
}

// Value imports only: `import x from`, `import {a} from`, `import './side-effect'`, `export {a} from`,
// `export * from`, dynamic `import('...')`, `require('...')`. Type-only forms are dropped.
function valueImports(text: string): string[] {
  const out: string[] = []
  const stmt =
    /(?:^|\n)\s*(import|export)\s+(type\s+)?([^'";]*?)\s*from\s*['"]([^'"]+)['"]|(?:^|\n)\s*import\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)/g
  let m: RegExpExecArray | null
  while ((m = stmt.exec(text))) {
    if (m[4]) {
      if (m[2]) continue // import type / export type
      const clause = m[3].trim()
      // `import { type A, type B } from` is type-only too
      if (
        /^\{[^}]*\}$/.test(clause) &&
        clause
          .slice(1, -1)
          .split(',')
          .every((x) => !x.trim() || /^type\s/.test(x.trim()))
      )
        continue
      out.push(m[4])
    } else out.push(m[5] ?? m[6] ?? m[7])
  }
  return out
}

function main(): void {
  const edges = new Map<string, Set<string>>()
  const where = new Map<string, string>()
  const violations: string[] = []
  for (const file of walk(SRC)) {
    const from = componentOf(file)
    for (const spec of valueImports(readFileSync(file, 'utf8'))) {
      const target = resolveImport(file, spec)
      if (!target) continue
      const to = componentOf(target)
      if (!to || to === from) continue
      // `import './x.schema'` orders schema units (FK / retention tables), a data-model dependency, not a call.
      if (/\.schema$/.test(spec)) continue
      const at = `${relative(SRC, file)} -> ${spec}`
      if (!from) {
        // Outside the components only the composition root may reach ENG (module registration).
        if (to === 'ENG' && !/^(app\.module|main|bootstrap)\.ts$/.test(relative(SRC, file)))
          violations.push(`non-component imports ENG: ${at}`)
        continue
      }
      if (!edges.has(from)) edges.set(from, new Set())
      edges.get(from)?.add(to)
      where.set(`${from}->${to}`, at)
      if (to === 'ENG' && !ENG_CALLERS.has(from))
        violations.push(`${from} reaches the Run write path (only HAC, SWP, VEX may): ${at}`)
      else if (!(ALLOWED[from] ?? []).includes(to))
        violations.push(`edge ${from} -> ${to} is not in integration §3.1: ${at}`)
    }
  }
  // Cycle check (DFS, colours).
  const colour = new Map<string, 0 | 1 | 2>()
  const stack: string[] = []
  const dfs = (n: string): void => {
    colour.set(n, 1)
    stack.push(n)
    for (const m of edges.get(n) ?? []) {
      if (colour.get(m) === 1)
        violations.push(
          `cycle: ${[...stack.slice(stack.indexOf(m)), m].join(' -> ')} (${where.get(`${n}->${m}`)})`,
        )
      else if (!colour.get(m)) dfs(m)
    }
    stack.pop()
    colour.set(n, 2)
  }
  for (const n of edges.keys()) if (!colour.get(n)) dfs(n)

  if (violations.length) {
    console.error(`FF-10: ${violations.length} violation(s):\n${violations.join('\n')}`)
    process.exit(1)
  }
  const list = [...edges].map(([a, b]) => `${a} -> ${[...b].sort().join(', ')}`).sort()
  console.log(
    `FF-10 OK: acyclic, every edge drawn, ENG reached only from ${[...ENG_CALLERS].join('/')}\n${list.join('\n')}`,
  )
}

main()
