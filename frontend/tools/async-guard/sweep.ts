// A source-level sweep for the two async-lifetime defects, over the whole frontend tree.
//
// Why source level rather than one behavioural test per store: the property both families need is
// "no call site does X", and a behavioural test can only assert it about the sites somebody wrote a
// test for. Parsing every function and asking the question of each is the only form of the assertion
// that also holds for code that does not exist yet -- which is the point, because both defects are
// fixes that failed to propagate rather than fixes nobody knew how to write.
//
// The counts are gated against a committed baseline that may only shrink, the shape
// `scripts/ratchets/trailer-sweep.js` uses against `ops/trailer-sweep/baseline.json`. A new violation -- in a
// new file or an old one -- pushes a count above its baseline and fails.

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { parse as parseSfc } from '@vue/compiler-sfc'
import ts from 'typescript'

export type RuleId = 'stale-result' | 'unsurfaced-failure'

export interface Violation {
  rule: RuleId
  /** Repo-relative, forward slashes, so the baseline reads the same on any checkout. */
  file: string
  /** The enclosing function, for a human reading the failure. */
  name: string
  line: number
}

/** The modules the two families name. Everything else is out of scope for this gate. */
const SCANNED_DIRS = ['src/components', 'src/harness', 'src/stores', 'src/views']

/**
 * A component only one feature uses lives in `src/<feature>/components/` (frontend/CLAUDE.md), so each
 * of those dirs is in scope as well: moving a component out of `src/components` must not take it out
 * of the gate.
 */
function featureComponentDirs(frontendRoot: string): string[] {
  return readdirSync(join(frontendRoot, 'src'))
    .map((entry) => `src/${entry}/components`)
    .filter((dir) => !SCANNED_DIRS.some((scanned) => dir.startsWith(`${scanned}/`)))
    .filter((dir) => existsSync(join(frontendRoot, ...dir.split('/'))))
}

/** Calling any of these is what "consults the guard" means. */
const GUARD_CALLS = ['settleLatest', 'loadSnapshot', 'settleToken', 'settleWhile', 'isCurrent']

/** Calling any of these is what "observes the failure" means, alongside a `catch` clause. */
const FAILURE_CALLS = [
  'settle',
  'settleLatest',
  'loadSnapshot',
  'settleToken',
  'settleWhile',
  'surfaced',
]

/**
 * The one way out of rule 2 that is not the baseline. Some actions reject ON PURPOSE because their
 * caller is the surface -- a dialog that has to show a refusal against the field the operator is
 * looking at, or a stateless helper whose two concurrent callers must keep their errors apart. Those
 * satisfy the invariant ("the failure reaches SOMETHING") and are not waiting to be converted, so
 * marking them says that, where a baseline entry would only say "not done yet".
 *
 * The marker is a claim about the caller, so it carries the caller's name:
 *   // async-guard: caller-surfaces -- ManualInterventionActions shows the refusal in the dialog
 */
const CALLER_SURFACES_MARKER = 'async-guard: caller-surfaces'

interface Source {
  file: string
  sourceFile: ts.SourceFile
  /** Line offset of the parsed text within the original file, so reported lines are real. */
  lineOffset: number
}

function walkFiles(root: string, dir: string, out: string[]): void {
  for (const dirent of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const entry = dirent.name
    if (!dirent.isFile() || entry.endsWith('.spec.ts') || entry.endsWith('.d.ts')) continue
    if (entry.endsWith('.ts') || entry.endsWith('.vue'))
      out.push(relative(root, join(dirent.parentPath, entry)).split(sep).join('/'))
  }
}

export function scannedFiles(frontendRoot: string): string[] {
  const out: string[] = []
  for (const dir of [...SCANNED_DIRS, ...featureComponentDirs(frontendRoot)]) {
    walkFiles(frontendRoot, join(frontendRoot, ...dir.split('/')), out)
  }
  return out.sort((a, b) => Number(a > b) - Number(a < b))
}

function parseSource(frontendRoot: string, file: string): Source | null {
  const text = readFileSync(join(frontendRoot, ...file.split('/')), 'utf8')
  if (file.endsWith('.ts')) {
    return {
      file,
      sourceFile: ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS),
      lineOffset: 0,
    }
  }
  const descriptor = parseSfc(text).descriptor
  const block = descriptor.scriptSetup ?? descriptor.script
  if (!block) return null
  return {
    file,
    sourceFile: ts.createSourceFile(
      file,
      block.content,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    ),
    lineOffset: block.loc.start.line - 1,
  }
}

type FunctionLike =
  | ts.FunctionDeclaration
  | ts.FunctionExpression
  | ts.ArrowFunction
  | ts.MethodDeclaration

function isFunctionLike(node: ts.Node): node is FunctionLike {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node)
  )
}

function isAsync(node: FunctionLike): boolean {
  return (node.modifiers ?? []).some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)
}

/** Every node inside `fn`'s body that is not inside a NESTED function. A nested callback has its own
 *  lifetime and is judged on its own. */
function ownNodes(fn: FunctionLike): ts.Node[] {
  const out: ts.Node[] = []
  const body = fn.body
  if (!body) return out
  const visit = (node: ts.Node) => {
    out.push(node)
    if (node !== body && isFunctionLike(node)) return
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(body, visit)
  return out
}

function functionName(fn: FunctionLike, sourceFile: ts.SourceFile): string {
  if (fn.name && ts.isIdentifier(fn.name)) return fn.name.text
  const parent = fn.parent
  if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name))
    return parent.name.text
  if (parent && ts.isPropertyAssignment(parent) && ts.isIdentifier(parent.name))
    return parent.name.text
  const { line } = sourceFile.getLineAndCharacterOfPosition(fn.getStart(sourceFile))
  return `<anonymous @${line + 1}>`
}

/** `this.x = …`, `x.value = …`, `this.x[k] = …`, `x.value[k] = …` — a write to reactive state. */
function isReactiveWrite(node: ts.Node): boolean {
  if (!ts.isBinaryExpression(node)) return false
  if (
    node.operatorToken.kind !== ts.SyntaxKind.EqualsToken &&
    node.operatorToken.kind !== ts.SyntaxKind.PlusEqualsToken &&
    node.operatorToken.kind !== ts.SyntaxKind.MinusEqualsToken
  ) {
    return false
  }
  let target: ts.Node = node.left
  while (ts.isElementAccessExpression(target) || ts.isNonNullExpression(target))
    target = target.expression
  if (!ts.isPropertyAccessExpression(target)) return false
  if (target.expression.kind === ts.SyntaxKind.ThisKeyword) return true
  return target.name.text === 'value'
}

/** `emit('update:text', …)` after an await is the same defect wearing a different hat: the parent is
 *  told about a result whose context is gone. */
function isEmitCall(node: ts.Node): boolean {
  return (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    (node.expression.text === 'emit' || node.expression.text === 'emits')
  )
}

function callsAnyOf(nodes: ts.Node[], names: readonly string[]): boolean {
  return nodes.some((node) => {
    if (!ts.isCallExpression(node)) return false
    const callee = node.expression
    let name: string | null = null
    if (ts.isIdentifier(callee)) name = callee.text
    else if (ts.isPropertyAccessExpression(callee)) name = callee.name.text
    return name !== null && names.includes(name)
  })
}

function lineOf(source: Source, node: ts.Node): number {
  return (
    source.sourceFile.getLineAndCharacterOfPosition(node.getStart(source.sourceFile)).line +
    1 +
    source.lineOffset
  )
}

// ---------------------------------------------------------------------------------------------
// Rule 1 — a stale async result is applied after its context changed
// ---------------------------------------------------------------------------------------------

/** Names bound from an awaited value: `const v = await f()`, `const [a, b] = await f()`. Assigning
 *  one of these to reactive state IS applying an async result. A write that merely happens after an
 *  await and carries none of its value (`this.loading = false`) is a different question. */
function awaitBoundNames(nodes: ts.Node[]): Set<string> {
  const names = new Set<string>()
  const collectBinding = (name: ts.BindingName) => {
    if (ts.isIdentifier(name)) names.add(name.text)
    else
      for (const element of name.elements) {
        if (ts.isBindingElement(element)) collectBinding(element.name)
      }
  }
  // `[a, b] = await f()` into variables declared earlier, which a `try` around the await forces.
  const collectTarget = (target: ts.Node) => {
    if (ts.isIdentifier(target)) names.add(target.text)
    else if (ts.isArrayLiteralExpression(target)) target.elements.forEach(collectTarget)
    else if (ts.isObjectLiteralExpression(target)) {
      for (const p of target.properties) {
        if (ts.isShorthandPropertyAssignment(p)) names.add(p.name.text)
        else if (ts.isPropertyAssignment(p)) collectTarget(p.initializer)
      }
    }
  }
  for (const node of nodes) {
    if (ts.isVariableDeclaration(node) && node.initializer && containsAwait(node.initializer)) {
      collectBinding(node.name)
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      containsAwait(node.right)
    ) {
      collectTarget(node.left)
    }
  }
  return names
}

function containsAwait(node: ts.Node): boolean {
  if (ts.isAwaitExpression(node)) return true
  let found = false
  ts.forEachChild(node, (child) => {
    if (!found && !isFunctionLike(child)) found = containsAwait(child)
  })
  return found
}

function referencesAny(node: ts.Node, names: Set<string>): boolean {
  if (ts.isIdentifier(node) && names.has(node.text)) return true
  let found = false
  ts.forEachChild(node, (child) => {
    if (!found) found = referencesAny(child, names)
  })
  return found
}

function staleResultViolations(source: Source): Violation[] {
  const out: Violation[] = []
  const visit = (node: ts.Node) => {
    if (isFunctionLike(node) && isAsync(node)) {
      const nodes = ownNodes(node)
      if (nodes.some(ts.isAwaitExpression)) {
        const bound = awaitBoundNames(nodes)
        // The defect is an async RESULT reaching reactive state (or the parent, through `emit`)
        // with nothing checking that the request is still the current one.
        const applied = nodes.some((n) => {
          if (isReactiveWrite(n) && ts.isBinaryExpression(n)) {
            return containsAwait(n.right) || referencesAny(n.right, bound)
          }
          if (isEmitCall(n) && ts.isCallExpression(n)) {
            return n.arguments.some((a) => containsAwait(a) || referencesAny(a, bound))
          }
          return false
        })
        if (applied && !callsAnyOf(nodes, GUARD_CALLS)) {
          out.push({
            rule: 'stale-result',
            file: source.file,
            name: functionName(node, source.sourceFile),
            line: lineOf(source, node),
          })
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(source.sourceFile, visit)
  return out
}

// ---------------------------------------------------------------------------------------------
// Rule 2 — an async failure has no visible surface
// ---------------------------------------------------------------------------------------------

/** The `actions: { … }` object of a `defineStore(…)` call, if this file declares one. */
export function storeActions(source: Source | null): FunctionLike[] {
  if (!source) return []
  const out: FunctionLike[] = []
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'defineStore'
    ) {
      const options = node.arguments.find(ts.isObjectLiteralExpression)
      const actions = options?.properties.find(
        (p): p is ts.PropertyAssignment =>
          ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === 'actions',
      )
      if (actions && ts.isObjectLiteralExpression(actions.initializer)) {
        for (const member of actions.initializer.properties) {
          if (ts.isMethodDeclaration(member)) out.push(member)
          else if (ts.isPropertyAssignment(member) && isFunctionLike(member.initializer)) {
            out.push(member.initializer)
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(source.sourceFile, visit)
  return out
}

/** True when the action carries the `caller-surfaces` marker in its own leading comments. */
function callerSurfaces(action: FunctionLike, sourceFile: ts.SourceFile): boolean {
  // A method's leading comments hang off its own start; a property-assigned function off the
  // property. Taking the widest start covers both without guessing which shape the store used.
  const node: ts.Node =
    action.parent && ts.isPropertyAssignment(action.parent) ? action.parent : action
  const ranges = ts.getLeadingCommentRanges(sourceFile.getFullText(), node.getFullStart()) ?? []
  return ranges.some((r) =>
    sourceFile.getFullText().slice(r.pos, r.end).includes(CALLER_SURFACES_MARKER),
  )
}

/** `this.otherAction(...)` — a call the store makes on itself. */
function isSelfCall(node: ts.Expression): boolean {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.expression.kind === ts.SyntaxKind.ThisKeyword
  )
}

/**
 * True when the action does nothing but await OTHER actions of the same store -- `prevCycle()`
 * awaiting `load()`, `setStatus()` awaiting `loadRuns()`, `loadSummary()` awaiting a `Promise.all`
 * of `this.guard(...)`. The failure is the callee's to record and the callee is checked in its own
 * right, so flagging the delegator counts one defect twice and buries the real sites.
 */
function delegatesToOwnActions(nodes: ts.Node[]): boolean {
  const awaits = nodes.filter(ts.isAwaitExpression)
  if (awaits.length === 0) return false
  return awaits.every((a) => {
    if (isSelfCall(a.expression)) return true
    // `await Promise.all([this.a(), this.b()])` / `allSettled`.
    if (!ts.isCallExpression(a.expression)) return false
    const callee = a.expression.expression
    const combinator =
      ts.isPropertyAccessExpression(callee) &&
      ts.isIdentifier(callee.expression) &&
      callee.expression.text === 'Promise' &&
      (callee.name.text === 'all' || callee.name.text === 'allSettled')
    if (!combinator) return false
    const list = a.expression.arguments[0]
    return (
      list !== undefined &&
      ts.isArrayLiteralExpression(list) &&
      list.elements.length > 0 &&
      list.elements.every((e) => isSelfCall(e))
    )
  })
}

function unsurfacedFailureViolations(source: Source): Violation[] {
  if (!source.file.startsWith('src/stores/')) return []
  const out: Violation[] = []
  for (const action of storeActions(source)) {
    const nodes = ownNodes(action)
    if (!nodes.some(ts.isAwaitExpression)) continue
    if (callerSurfaces(action, source.sourceFile)) continue
    if (delegatesToOwnActions(nodes)) continue
    const handled = nodes.some(ts.isCatchClause) || callsAnyOf(nodes, FAILURE_CALLS)
    if (!handled) {
      out.push({
        rule: 'unsurfaced-failure',
        file: source.file,
        name: functionName(action, source.sourceFile),
        line: lineOf(source, action),
      })
    }
  }
  return out
}

// ---------------------------------------------------------------------------------------------

export function sweep(frontendRoot: string): Violation[] {
  const out: Violation[] = []
  for (const file of scannedFiles(frontendRoot)) {
    const source = parseSource(frontendRoot, file)
    if (!source) continue
    out.push(...staleResultViolations(source), ...unsurfacedFailureViolations(source))
  }
  return out
}

/** `{ 'stale-result': { 'src/views/X.vue': 2 }, … }` — the shape the baseline stores. */
export function countByFile(violations: Violation[]): Record<RuleId, Record<string, number>> {
  const counts: Record<RuleId, Record<string, number>> = {
    'stale-result': {},
    'unsurfaced-failure': {},
  }
  for (const v of violations) {
    counts[v.rule][v.file] = (counts[v.rule][v.file] ?? 0) + 1
  }
  return counts
}

/** Exported so the spec can assert the action enumeration still finds actions -- a rule that stops
 *  matching anything passes vacuously, which is the classic way a gate like this dies quietly. */
export function actionsOf(frontendRoot: string, file: string): string[] {
  const source = parseSource(frontendRoot, file)
  return storeActions(source).map((fn) => functionName(fn, source!.sourceFile))
}
