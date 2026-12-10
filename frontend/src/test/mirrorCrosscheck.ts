// Shared helper for the `?raw` mirror crosschecks (src/contractMirrors.crosscheck.spec.ts). The
// frontend keeps hand-written copies of backend contracts; a spec reads both sources as text (`?raw`,
// because this package has no @types/node, and a moved backend file then fails the transform, which
// is still a red test and never a silent skip) and compares what a declaration is made of.

export function stripComments(source: string): string {
  // Line comments first: a line comment may mention `/**` (a glob), which would otherwise open a
  // block comment that swallows real code.
  return source.replace(/(^|[^:'"`])\/\/.*$/gm, '$1').replace(/\/\*[\s\S]*?\*\//g, '')
}

const BOUNDARY = /^(?:export |const |let |type |interface |function |class |enum |async |declare )/m

// The text of one top-level declaration (`export` is optional), up to the next top-level statement.
export function declaration(source: string, name: string): string | null {
  const code = stripComments(source)
  const start = code.search(
    new RegExp(
      `^(?:export )?(?:declare )?(?:const enum|enum|type|interface|const|abstract class|class|function) ${name}\\b`,
      'm',
    ),
  )
  if (start < 0) return null
  const rest = code.slice(start + 1)
  const next = rest.search(BOUNDARY)
  return code.slice(start, next < 0 ? undefined : start + 1 + next)
}

export function exportedNames(source: string): string[] {
  const code = stripComments(source)
  return [
    ...code.matchAll(/^export (?:declare )?(?:const enum|enum|type|interface|const) (\w+)/gm),
  ].map((m) => m[1])
}

// Field names that sit directly in the declaration's own shape(s): bracket depth 1, so a nested inline
// object in a field's type is not collected.
export function fieldsOf(body: string): string[] {
  const fields = new Set<string>()
  let depth = 0
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]
    if (ch === '{') depth++
    else if (ch === '}') depth--
    else if (depth === 1) {
      const prev = body[i - 1]
      if (prev === undefined || /[\s{;,]/.test(prev)) {
        const m = /^(?:readonly )?(\w+)\??:/.exec(body.slice(i))
        if (m) {
          fields.add(m[1])
          i += m[0].length - 1
        }
      }
    }
  }
  return [...fields].sort()
}

// The string literals and numbers a declaration mentions: union members, const-array members,
// limits. Field names are compared separately.
export function literalsOf(body: string): string[] {
  const out = new Set<string>()
  for (const m of body.matchAll(/'([^']*)'|"([^"]*)"/g)) out.add(m[1] ?? m[2])
  for (const m of body.replace(/'[^']*'|"[^"]*"/g, '').matchAll(/(?<![\w.])\d[\d_.]*/g))
    out.add(m[0].replace(/_/g, ''))
  return [...out].sort()
}

export interface Shape {
  fields: string[]
  literals: string[]
}

export function shapeOf(source: string, name: string): Shape {
  const body = declaration(source, name)
  if (body === null) throw new Error(`${name} is not declared`)
  // A declaration with object shapes is compared by its field names; one without (a union of
  // literals, a const list, a limit) by its literals and numbers. Literals inside object shapes are
  // examples and defaults, not the contract, and would only make the guard noisy.
  const objectShaped = body.replace(/'[^']*'|"[^"]*"/g, '').includes('{')
  return { fields: fieldsOf(body), literals: objectShaped ? [] : literalsOf(body) }
}

export interface MirrorPair {
  // Display label, normally the frontend file.
  mirror: string
  mirrorSource: string
  backendSource: string
  // Names that are declared on both sides under the same name and must agree exactly. `'*'` means
  // every exported name both sides declare.
  same?: string[] | '*'
  // Different names on the two sides: [frontend name, backend name].
  renamed?: Array<[string, string]>
  // Names where the frontend knowingly carries a subset (fields and literals); every one of its
  // members must still exist on the backend.
  subset?: string[]
  // Declarations the frontend builds from a different backend declaration or composition:
  // [frontend name, backend names whose fields are merged].
  merged?: Array<[string, string[]]>
  // Logic mirrors: [frontend name, backend name] of two functions or consts whose literals and
  // numbers (thresholds, vocabularies, limits) must be the same.
  functions?: Array<[string, string]>
  // Fields a frontend declaration reads that must exist on the backend declaration of that name,
  // for mirrors that deliberately keep a different local shape.
  fieldsIn?: Array<[string, string[]]>
  // Text that must still occur in both files (a limit, a station name): for a logic mirror whose
  // implementation differs but whose constants must not.
  contains?: string[]
  // The controller prefix of the REST client: the mirror must still call this path.
  route?: string
  // Names to leave out of a `'*'` comparison, with the reason in the entry's comment.
  except?: string[]
}

export function checkPair(pair: MirrorPair): Array<{ title: string; run: () => void }> {
  const tests: Array<{ title: string; run: () => void }> = []
  let names: string[] = []
  if (pair.same === '*') {
    const back = new Set(exportedNames(pair.backendSource))
    names = exportedNames(pair.mirrorSource).filter(
      (n) => back.has(n) && !(pair.except ?? []).includes(n) && !(pair.subset ?? []).includes(n),
    )
    tests.push({
      title: 'shares at least one declaration with the backend',
      run: () => {
        if (names.length === 0) throw new Error('no declaration is shared: wrong backend file?')
      },
    })
  } else {
    names = pair.same ?? []
  }
  for (const n of names) {
    tests.push({
      title: `${n} agrees with the backend`,
      run: () => {
        const a = shapeOf(pair.mirrorSource, n)
        const b = shapeOf(pair.backendSource, n)
        if (JSON.stringify(a) !== JSON.stringify(b))
          throw new Error(
            `${n} drifted\nmirror:  ${JSON.stringify(a)}\nbackend: ${JSON.stringify(b)}`,
          )
      },
    })
  }
  for (const [f, b] of pair.renamed ?? []) {
    tests.push({
      title: `${f} agrees with backend ${b}`,
      run: () => {
        const x = shapeOf(pair.mirrorSource, f)
        const y = shapeOf(pair.backendSource, b)
        if (JSON.stringify(x) !== JSON.stringify(y))
          throw new Error(
            `${f} drifted\nmirror:  ${JSON.stringify(x)}\nbackend: ${JSON.stringify(y)}`,
          )
      },
    })
  }
  for (const [f, bs] of pair.merged ?? []) {
    tests.push({
      title: `${f} is within the merged backend ${bs.join(' + ')}`,
      run: () => {
        const x = shapeOf(pair.mirrorSource, f).fields
        const y = [...new Set(bs.flatMap((b) => shapeOf(pair.backendSource, b).fields))].sort()
        // The frontend may drop what the server keeps to itself (owner, timestamps); it may not
        // carry a field the merged backend shape lacks.
        const extra = x.filter((n) => !y.includes(n))
        if (extra.length > 0) throw new Error(`${f} has fields the backend lacks: ${extra}`)
      },
    })
  }
  for (const [f, b] of pair.functions ?? []) {
    tests.push({
      title: `${f} uses the same literals and numbers as backend ${b}`,
      run: () => {
        const x = literalsOf(declaration(pair.mirrorSource, f) ?? failMissing(f))
        const y = literalsOf(declaration(pair.backendSource, b) ?? failMissing(b))
        if (JSON.stringify(x) !== JSON.stringify(y))
          throw new Error(`${f} drifted\nmirror:  ${x}\nbackend: ${y}`)
      },
    })
  }
  for (const [n, names] of pair.fieldsIn ?? []) {
    tests.push({
      title: `${n} still carries ${names.join(', ')} on both sides`,
      run: () => {
        const a = shapeOf(pair.mirrorSource, n).fields
        const b = shapeOf(pair.backendSource, n).fields
        const missing = names.filter((x) => !a.includes(x) || !b.includes(x))
        if (missing.length > 0) throw new Error(`${n} lost ${missing}`)
      },
    })
  }
  for (const text of pair.contains ?? []) {
    tests.push({
      title: `both sides still mention ${text}`,
      run: () => {
        const where = [
          ['mirror', pair.mirrorSource],
          ['backend', pair.backendSource],
        ].filter(([, src]) => !stripComments(src).includes(text))
        if (where.length > 0) throw new Error(`${text} is missing on: ${where.map((w) => w[0])}`)
      },
    })
  }
  if (pair.route !== undefined) {
    const route = pair.route
    tests.push({
      title: `still calls ${route}`,
      run: () => {
        if (!pair.mirrorSource.includes(route)) throw new Error(`${route} is not called any more`)
      },
    })
  }
  for (const n of pair.subset ?? []) {
    tests.push({
      title: `${n} is a subset of the backend`,
      run: () => {
        const a = shapeOf(pair.mirrorSource, n)
        const b = shapeOf(pair.backendSource, n)
        const missing = [
          ...a.fields.filter((x) => !b.fields.includes(x)),
          ...a.literals.filter((x) => !b.literals.includes(x)),
        ]
        if (missing.length > 0) throw new Error(`${n} has members the backend lacks: ${missing}`)
      },
    })
  }
  return tests
}

function failMissing(name: string): never {
  throw new Error(`${name} is not declared`)
}
