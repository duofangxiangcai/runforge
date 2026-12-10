import {
  declarationOf,
  parsePathDeclaration,
  parseProjectDeclarations,
  pathAllowed,
  type PathDeclaration,
} from './gitlab-path-filter'

// A declaration with both halves stated, so every test says what it declares on BOTH sides rather
// than relying on a default the reader of the test cannot see.
const declare = (over: Partial<PathDeclaration> = {}): PathDeclaration => ({
  ingested: [],
  excluded: [],
  ...over,
})

describe('pathAllowed', () => {
  it('reads a trailing slash as everything below it', () => {
    const decl = declare({ ingested: ['docs/design/'] })
    expect(pathAllowed('docs/design/a.md', decl)).toBe(true)
    expect(pathAllowed('docs/design/deep/b.md', decl)).toBe(true)
    expect(pathAllowed('docs/plans/a.md', decl)).toBe(false)
  })

  it("matches '**' across a slash and keeps '*' inside one segment", () => {
    expect(pathAllowed('docs/a/b/c.md', declare({ ingested: ['docs/**'] }))).toBe(true)

    const oneSegment = declare({ ingested: ['docs/*.md'] })
    expect(pathAllowed('docs/README.md', oneSegment)).toBe(true)
    expect(pathAllowed('docs/design/a.md', oneSegment)).toBe(false)
  })

  // The direction that fails closed, and the one the whole filter stands on: a page that both lists
  // name is a page somebody declared as "never a wiki page", and an ingest glob written later must
  // not quietly take it back.
  it('lets excluded win over ingested, always', () => {
    const decl = declare({
      ingested: ['docs/**'],
      excluded: ['docs/IMPLEMENTATION-STATUS.md'],
    })
    expect(pathAllowed('docs/design/a.md', decl)).toBe(true)
    expect(pathAllowed('docs/IMPLEMENTATION-STATUS.md', decl)).toBe(false)

    // Also when both sides are globs and the excluded one is the narrower.
    const nested = declare({ ingested: ['docs/design/**'], excluded: ['docs/design/private/**'] })
    expect(pathAllowed('docs/design/public.md', nested)).toBe(true)
    expect(pathAllowed('docs/design/private/secret.md', nested)).toBe(false)
  })

  it('allows everything not excluded when the ingested list is empty', () => {
    const decl = declare({ excluded: ['docs/plans/**'] })
    expect(pathAllowed('anything/at/all.md', decl)).toBe(true)
    expect(pathAllowed('docs/plans/old.md', decl)).toBe(false)
  })

  it('allows an ordinary path when nothing is declared at all', () => {
    expect(pathAllowed('docs/design/a.md', declare())).toBe(true)
  })

  it('refuses a path no entry of a non-empty ingested list names', () => {
    expect(pathAllowed('src/main.ts', declare({ ingested: ['docs/**'] }))).toBe(false)
  })

  it("normalizes a leading './' or '/' away, on the path and on the declared entry", () => {
    expect(pathAllowed('./docs/design/a.md', declare({ ingested: ['docs/design/**'] }))).toBe(true)
    expect(pathAllowed('/docs/design/a.md', declare({ ingested: ['docs/design/**'] }))).toBe(true)
    expect(pathAllowed('docs/plans/a.md', declare({ excluded: ['./docs/plans/**'] }))).toBe(false)
  })

  // A path that walks upward is inside an excluded directory as a FILE while being outside it as a
  // string, so string matching alone would answer "allowed" for a file the declaration excludes.
  it("refuses a path with a '..' segment instead of matching its literal string", () => {
    const decl = declare({ ingested: ['docs/**'], excluded: ['docs/plans/**'] })
    expect(pathAllowed('docs/design/../plans/secret.md', decl)).toBe(false)
  })

  it('refuses a blank path, which is no file', () => {
    expect(pathAllowed('', declare())).toBe(false)
    expect(pathAllowed('   ', declare())).toBe(false)
    expect(pathAllowed('/', declare())).toBe(false)
  })

  // The glob vocabulary is exactly '**', '*' and a trailing slash. Every other regular-expression
  // metacharacter has to stay a literal, because a '?' read as a quantifier would make an ingest
  // entry stand for MORE paths than it declares.
  it("treats a '?' in a declared entry as a literal, not as a quantifier", () => {
    const decl = declare({ ingested: ['docs/a?.md'] })
    expect(pathAllowed('docs/a?.md', decl)).toBe(true)
    expect(pathAllowed('docs/a.md', decl)).toBe(false)
    expect(pathAllowed('docs/.md', decl)).toBe(false)
  })
})

describe('parsePathDeclaration', () => {
  const env =
    (values: Record<string, string | undefined>) =>
    (key: string): string | undefined =>
      values[key]

  it('splits both variables on commas, trims and drops blank entries', () => {
    const decl = parsePathDeclaration(
      env({
        KB_GITLAB_INGEST_PATHS: 'docs/design/** , docs/README.md ,, docs/runbooks/**',
        KB_GITLAB_EXCLUDE_PATHS: ' docs/plans/** ',
      }),
    )
    expect(decl).toEqual({
      ingested: ['docs/design/**', 'docs/README.md', 'docs/runbooks/**'],
      excluded: ['docs/plans/**'],
    })
  })

  // Every deployment today configures neither variable, and the empty declaration is what keeps the
  // filter from emptying their knowledge base on deploy.
  it('is two empty lists when neither variable is set', () => {
    expect(parsePathDeclaration(env({}))).toEqual({ ingested: [], excluded: [] })
  })

  it('is two empty lists when a variable is present but holds only separators', () => {
    const decl = parsePathDeclaration(
      env({ KB_GITLAB_INGEST_PATHS: '  ', KB_GITLAB_EXCLUDE_PATHS: ',,, ,' }),
    )
    expect(decl).toEqual({ ingested: [], excluded: [] })
  })
})

// The test that connects the declaration to its enforcement: the paths this repository states in
// `docs/README.md` section 12, parsed by the reader that section names, fed to the filter that has to
// obey them. Without this the two halves could drift apart and both stay green.
describe('per-project declarations', () => {
  const env: Record<string, string> = {
    KB_GITLAB_INGEST_PATHS: 'docs/**,workbench-demo/a=docs/design/**',
    KB_GITLAB_EXCLUDE_PATHS: 'workbench-demo/a=docs/plans/**, workbench-demo/b=drafts/',
  }
  const get = (k: string): string | undefined => env[k]
  const projects = ['workbench-demo/a', 'workbench-demo/b', 'workbench-demo/c']

  it('keeps scoped entries out of the shared declaration', () => {
    expect(parsePathDeclaration(get)).toEqual({ ingested: ['docs/**'], excluded: [] })
  })

  it('collects the scoped entries of each project', () => {
    expect(parseProjectDeclarations(get, projects)).toEqual({
      'workbench-demo/a': { ingested: ['docs/design/**'], excluded: ['docs/plans/**'] },
      'workbench-demo/b': { ingested: [], excluded: ['drafts/'] },
    })
  })

  it('falls back to the shared declaration for a project with none of its own', () => {
    const shared = parsePathDeclaration(get)
    const own = parseProjectDeclarations(get, projects)
    expect(declarationOf('workbench-demo/c', shared, own)).toBe(shared)
    expect(declarationOf('workbench-demo/a', shared, own)).toBe(own['workbench-demo/a'])
  })

  it('stops the boot on a scope naming a project that is not ingested, or an empty side', () => {
    const bad = (value: string): (() => unknown) => {
      return () =>
        parseProjectDeclarations(
          (k) => (k === 'KB_GITLAB_INGEST_PATHS' ? value : undefined),
          projects,
        )
    }
    expect(bad('workbench-demo/typo=docs/**')).toThrow(/not one of KB_GITLAB_PROJECTS/)
    expect(bad('workbench-demo/a=')).toThrow(/not project=path/)
  })
})
