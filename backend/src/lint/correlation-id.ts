// HLT §4.6 correlation lint (D-13.10): in Run-scoped code, a log call inside a function that has the Run id in scope
// (a parameter or variable named `runId`) must carry it in the log call. A call is any `<x>.logger.<level>(...)`,
// `<x>.log.<level>(...)` or `logger.<level>(...)` / `log.<level>(...)`; "carries it" = the call's arguments mention `runId`
// (message, field object, or a context spread that contains it).
// Run from backend/ with required env/DB: npx ts-node --transpile-only src/lint/correlation-id.ts   (exit 1 on a violation)
import { readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import * as ts from 'typescript'
import { walk } from './walk'

const SRC = join(__dirname, '..')
// Run-scoped components (the ones that act for one Run).
const RUN_SCOPED = [
  'engine/eng',
  'engine/hac',
  'engine/la',
  'engine/swp',
  'visit/vex',
  'visit/jdg',
  'runtime/cap',
  'edges/ext/drain',
]
const LEVELS = new Set(['log', 'debug', 'verbose', 'warn', 'error', 'info', 'fatal'])
const LOGGERS = new Set(['logger', 'log'])

const isFn = (n: ts.Node): n is ts.FunctionLikeDeclaration =>
  ts.isFunctionDeclaration(n) ||
  ts.isMethodDeclaration(n) ||
  ts.isArrowFunction(n) ||
  ts.isFunctionExpression(n) ||
  ts.isConstructorDeclaration(n)

function bindsRunId(name: ts.BindingName): boolean {
  if (ts.isIdentifier(name)) return name.text === 'runId'
  return name.elements.some((e) => !ts.isOmittedExpression(e) && bindsRunId(e.name))
}

// Does this function declare runId (parameter, destructured parameter, or variable in its own body)?
function declaresRunId(fn: ts.FunctionLikeDeclaration): boolean {
  if (fn.parameters.some((p) => bindsRunId(p.name))) return true
  let found = false
  const visit = (n: ts.Node): void => {
    if (found || (n !== fn && isFn(n))) return
    if (ts.isVariableDeclaration(n) && bindsRunId(n.name)) found = true
    else ts.forEachChild(n, visit)
  }
  if (fn.body) ts.forEachChild(fn.body, visit)
  return found
}

function loggerCall(call: ts.CallExpression): boolean {
  const e = call.expression
  if (!ts.isPropertyAccessExpression(e) || !LEVELS.has(e.name.text)) return false
  const target = e.expression
  const base = ts.isPropertyAccessExpression(target)
    ? target.name.text
    : ts.isIdentifier(target)
      ? target.text
      : ''
  return LOGGERS.has(base)
}

export function correlationViolations(): string[] {
  const bad: string[] = []
  for (const dir of RUN_SCOPED) {
    for (const file of walk(join(SRC, dir))) {
      const text = readFileSync(file, 'utf8')
      const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
      const visit = (n: ts.Node, scoped: boolean): void => {
        const here = isFn(n) ? scoped || declaresRunId(n) : scoped
        if (
          ts.isCallExpression(n) &&
          here &&
          loggerCall(n) &&
          !n.arguments.some((a) => a.getText(sf).includes('runId'))
        ) {
          const { line } = sf.getLineAndCharacterOfPosition(n.getStart(sf))
          bad.push(
            `${relative(SRC, file)}:${line + 1} log call without runId in a function that has it`,
          )
        }
        ts.forEachChild(n, (c) => visit(c, here))
      }
      visit(sf, false)
    }
  }
  return bad
}

if (require.main === module) {
  const bad = correlationViolations()
  if (bad.length) {
    console.error(`correlation lint: ${bad.length} log call(s):\n${bad.join('\n')}`)
    process.exit(1)
  }
  console.log(`correlation lint OK: Run-scoped log calls carry runId (${RUN_SCOPED.join(', ')})`)
}
