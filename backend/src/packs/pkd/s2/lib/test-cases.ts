// Test-case extraction, copied from the old station-2 collect-test-hygiene.ts (the pure scan): the
// cases of one test file and the functions it declares whose own body asserts. The file text now
// arrives in the pkd.diff@1 fact instead of a git read.
import {
  hasAssertion,
  type HygieneEvidence,
  type SkipMarker,
  type TestSource,
} from './test-hygiene'

// One test case: the framework call, its name, and the body up to the next case or end of file.
// `test-hygiene.ts` runs a PREDICATE over the body, so the body has to be the real source — a
// summary or a count would be the `countAssertions` lower bound that file refuses by name.
//
// `it`/`test`, an optional `.skip`/`.only`, and an optional `.each` — the last of which changes
// where the case's NAME actually lives: `.each(table)` or `` .each`table` `` comes first, and the
// name is the first argument of the CALL THAT FOLLOWS IT. A single regex cannot see that, because
// `.each`'s table argument can itself contain nested `()`/`[]`/`{}` and quoted strings — regex
// cannot balance brackets — so this is a small hand-rolled scan instead: find the opener with a
// regex, then walk forward past whatever `.each` puts in the way.
const OPENER = /\b(it|test)(\.skip|\.only)?(\.each)?/g
const NAME = /^\s*(['"`])((?:\\.|(?!\1).)*)\1/
const MARKER_KIND: Record<string, SkipMarker['marker']> = { '.skip': 'skip', '.only': 'only' }
const TICKET = /\b([A-Z][A-Z0-9]+-\d+)\b/

// the call that names the case are sometimes separated by a comment, not just whitespace.
function skipInsignificant(source: string, at: number): number {
  let i = at
  for (;;) {
    const before = i
    while (i < source.length && /\s/.test(source[i])) i++
    if (source.startsWith('//', i)) {
      const nl = source.indexOf('\n', i)
      i = nl === -1 ? source.length : nl
    } else if (source.startsWith('/*', i)) {
      const end = source.indexOf('*/', i + 2)
      i = end === -1 ? source.length : end + 2
    }
    if (i === before) return i
  }
}

// Skips a single-or-double-quoted string starting at `source[at]`, honouring `\`-escapes so a
// quote inside the string cannot look like the closing one.
function skipQuoted(source: string, at: number): number {
  const quote = source[at]
  let i = at + 1
  while (i < source.length) {
    if (source[i] === '\\') {
      i += 2
      continue
    }
    if (source[i] === quote) return i + 1
    i++
  }
  return source.length
}

// Skips a backtick template starting at `source[at]`, treating each `${...}` interpolation as its
// own balanced group (via `skipGroup`) so a stray backtick, quote, or bracket inside one cannot
// end the template early or unbalance the count around it.
function skipTemplate(source: string, at: number): number {
  let i = at + 1
  while (i < source.length) {
    if (source[i] === '\\') {
      i += 2
      continue
    }
    if (source[i] === '`') return i + 1
    if (source[i] === '$' && source[i + 1] === '{') {
      i = skipGroup(source, i + 1)
      continue
    }
    i++
  }
  return source.length
}

// Skips one balanced construct starting at `source[at]`, which must be `(`, `[`, `{`, a quote, or
// a backtick. Quoted and templated strings are treated as opaque — a bracket inside one does not
// count — so this is safe against `.each(['a)b'])` and friends.
function skipGroup(source: string, at: number): number {
  const open = source[at]
  if (open === '`') return skipTemplate(source, at)
  if (open === "'" || open === '"') return skipQuoted(source, at)
  let depth = 0
  let i = at
  while (i < source.length) {
    const ch = source[i]
    if (ch === '(' || ch === '[' || ch === '{') {
      depth++
      i++
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth--
      i++
      if (depth === 0) return i
    } else if (ch === "'" || ch === '"') {
      i = skipQuoted(source, i)
    } else if (ch === '`') {
      i = skipTemplate(source, i)
    } else {
      i++
    }
  }
  return source.length
}

interface CaseMatch {
  index: number
  marker?: string
  name: string
}

// Finds every `it`/`test` case in `source`, in order, including `.each` forms. What it still
// cannot see, stated rather than left silent:
//   - a name that is not a literal string or template (a variable, a computed expression, a
//     spread) — the case is skipped entirely, same limitation the plain-call form always had;
//   - a modifier other than `.skip`/`.only` (`.concurrent`, `.failing`, `.todo`, …) anywhere
//     before or after `.each` (`it.concurrent.each(...)`, `it.each.skip(...)`, …) — `OPENER`'s
//     optional groups do not match it, the match collapses to bare `it`/`test`, and the
//     `source[pos] !== '('` guard right after then sees the unmatched modifier and discards the
//     candidate. The case produces NO entry at all — invisible to the gate, the same failure
//     class as the `.each` gap this change closes, not merely marker-less. Not currently
//     reachable in this repository (no `.concurrent.each` / `.failing.each` site exists here
//     today), and adding support for it is out of this change's scope;
//   - `describe.each` — out of scope by design: it is not a test case, and the `it`s inside it are
//     found on their own.
function findCases(source: string): CaseMatch[] {
  const cases: CaseMatch[] = []
  for (const opener of source.matchAll(OPENER)) {
    const index = opener.index ?? 0
    const marker = opener[2]
    const each = opener[3] !== undefined
    let pos = skipInsignificant(source, index + opener[0].length)

    if (each) {
      if (source[pos] !== '(' && source[pos] !== '`') continue // `.each` used as a plain identifier
      pos = skipInsignificant(source, skipGroup(source, pos))
    }
    if (source[pos] !== '(') continue // no call follows — not a case (e.g. `it` used as a word)

    const nameMatch = NAME.exec(source.slice(pos + 1))
    if (nameMatch === null) continue // the name is not a literal — see the note above

    cases.push({ index, marker, name: nameMatch[2] })
  }
  return cases
}

// --- assertion helpers -----------------------------------------------------------------------------
//
// A test may assert through a helper: `expectFieldStillDisabledWithValue(control, value)` in the
// live run of ticket 151 (JobRun 41, 2026-10-16), whose contract had every acceptance test use it.
// The gate counts a call to such a helper only when its OWN body asserts, so this finds the
// functions a test file declares, and the ones it imports from a relative module or through a
// `tsconfig.json` path alias, whose bodies do.
// Read at the same ref as the test file. One level of import, not the whole graph: a helper module
// is read because a judged test file names it, never because it is somewhere in the tree.

// `function name(`, `export async function name<T>(`, `const name = (`, `const name = async (`,
// `const name = function (`. Group 1 or 2 is the name; the match ends on the opening parenthesis
// of the parameters. Built from parts to keep each readable; every optional whitespace run is
// anchored to the token before it, so no two adjacent `\s*` compete for the same characters.
const DECLARATION_START = /(?:^|[^\w$.])(?:export\s+)?/
const FUNCTION_DECLARATION =
  /(?:async\s+)?function\s*(?:\*\s*)?([A-Za-z_$][\w$]*)\s*(?:<[^>()]*>\s*)?\(/
const FUNCTION_EXPRESSION_HEAD = /function\b\s*(?:\*\s*)?(?:[\w$]+\s*)?/
const VARIABLE_DECLARATION = new RegExp(
  String.raw`(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:${FUNCTION_EXPRESSION_HEAD.source})?\(`,
)
const DECLARATION = new RegExp(
  `${DECLARATION_START.source}${FUNCTION_DECLARATION.source}|` +
    `${DECLARATION_START.source}${VARIABLE_DECLARATION.source}`,
  'g',
)
function functionBody(source: string, paren: number): string {
  let i = skipGroup(source, paren)
  while (i < source.length && source[i] !== '{' && !source.startsWith('=>', i)) i++
  if (source.startsWith('=>', i)) {
    const start = skipInsignificant(source, i + 2)
    if (source[start] !== '{') {
      const nl = source.indexOf('\n', start)
      return source.slice(start, nl === -1 ? source.length : nl)
    }
    i = start
  }
  return i < source.length ? source.slice(i, skipGroup(source, i)) : ''
}

// The functions `source` declares whose own body asserts, directly or through another such function
// of the same file (repeated until nothing changes, so the order of declaration does not matter).
export function assertingFunctions(source: string): Set<string> {
  const declared = [...source.matchAll(DECLARATION)].map((m) => ({
    name: (m[1] ?? m[2]) as string,
    body: functionBody(source, (m.index ?? 0) + m[0].length - 1),
  }))
  const asserting = new Set<string>()
  for (let grew = true; grew; ) {
    grew = false
    for (const { name, body } of declared) {
      if (asserting.has(name) || !hasAssertion(body, [...asserting])) continue
      asserting.add(name)
      grew = true
    }
  }
  return asserting
}

/** Hygiene evidence of the changed test files (`files`: path → text after the change). */
export function hygieneEvidence(
  files: ReadonlyArray<{ path: string; content: string }>,
): HygieneEvidence {
  const tests: TestSource[] = []
  const newMarkers: SkipMarker[] = []
  for (const { path: file, content: source } of files) {
    const cases = findCases(source)
    const helpers = cases.length === 0 ? [] : [...assertingFunctions(source)]
    cases.forEach((testCase, index) => {
      const end = cases[index + 1]?.index ?? source.length
      const body = source.slice(testCase.index, end)
      tests.push({
        file,
        name: testCase.name,
        body,
        ...(helpers.length > 0 ? { assertionHelpers: helpers } : {}),
      })
      const kind = testCase.marker === undefined ? undefined : MARKER_KIND[testCase.marker]
      if (kind !== undefined) {
        const firstLine = body.split('\n')[0] ?? ''
        newMarkers.push({ file, marker: kind, ticket: TICKET.exec(firstLine)?.[1] ?? null })
      }
    })
  }
  return {
    tests,
    newMarkers,
    excludedFromRun: [],
    excludedNotMeasured: 'the runner test listing is not part of the diff fact',
  }
}
