// The enforcement half of `UC-KNOW-21`: "Each project states its ingested and excluded paths in the
// index of its own document tree. The boundary is only as good as that declaration"
// (know-knowledge-and-context-architecture.md:609-610). Until WP-39.6 this repository's declaration
// (`docs/README.md` section 12) was a statement of intent: `gitlab-source-reader.ts` filtered by file
// extension and had no path filter, which `docs/README.md` section 5 records as debt and the WP-39.6
// plan carries as D10. This file is that filter, and the corpus notes there is no check for a MISSING
// declaration either (`know-knowledge-and-context-architecture.md:985-987`), which is why an absent
// declaration is a legal state below.
//
// Deliberately free of I/O and of NestJS: it is a pure predicate over strings so the ingest path can
// hold it without touching the disk. In particular it does NOT import
// `harness/knowledge-layers/layer-declaration.ts`, which resolves the repository root with
// `readFileSync` at module load; that reader belongs to the repository's own declaration and is used
// from the spec, not from the ingest path.

export interface PathDeclaration {
  // What may become a wiki page. EMPTY means "nothing declared", which allows everything not
  // excluded, and that default is load-bearing rather than lazy: no deployment configures the two
  // variables today, so a filter that refused everything on an empty list would silently empty the
  // knowledge base on the deploy that introduced it.
  ingested: string[]
  // What stays in the repository and never becomes a wiki page. Beats `ingested` on any path both
  // name (see `pathAllowed`).
  excluded: string[]
}

// Env to declaration. Comma-separated, trimmed, blanks dropped, mirroring how
// `parseGitLabKbConfig` reads `KB_GITLAB_PROJECTS`. Never null: "no declaration" is two empty lists
// and not a missing object, so no caller has to branch on whether a declaration exists.
//
// This is the SHARED declaration: the entries that name no project. An entry written `project=path`
// belongs to that project alone (`parseProjectDeclarations`) and is not part of the shared lists,
// so a scoped entry never widens or narrows another project's boundary.
export function parsePathDeclaration(get: (key: string) => string | undefined): PathDeclaration {
  return {
    ingested: splitPaths(get('KB_GITLAB_INGEST_PATHS')).filter((e) => scopeOf(e) === undefined),
    excluded: splitPaths(get('KB_GITLAB_EXCLUDE_PATHS')).filter((e) => scopeOf(e) === undefined),
  }
}

// `project=path` to its parts, or undefined for an unscoped entry. A file path never contains `=`
// in this vocabulary (`*`, `**`, a trailing `/`), so the first `=` is the scope separator.
function scopeOf(entry: string): { project: string; path: string } | undefined {
  const at = entry.indexOf('=')
  if (at < 0) return undefined
  return { project: entry.slice(0, at).trim(), path: entry.slice(at + 1).trim() }
}

// The boundary of EACH project (WP-41.20, O-62). The same two variables, but an entry may be scoped
// with `project=path`, and a project with any scoped entry is governed by its own entries only. A
// project with none keeps the shared declaration (`declarationOf`), so a deployment that scoped
// nothing behaves exactly as before.
//
// An entry scoped to a project this reader does not ingest, or with an empty side, stops the boot:
// a boundary written for a typo'd project name would otherwise describe nothing and let the real
// project through under the shared (possibly empty, ingest-everything) declaration.
export function parseProjectDeclarations(
  get: (key: string) => string | undefined,
  projects: string[],
): Record<string, PathDeclaration> {
  const out: Record<string, PathDeclaration> = {}
  const add = (variable: string, kind: keyof PathDeclaration): void => {
    for (const entry of splitPaths(get(variable))) {
      const scoped = scopeOf(entry)
      if (scoped === undefined) continue
      if (scoped.project === '' || scoped.path === '') {
        throw new Error(`${variable}: "${entry}" is not project=path`)
      }
      if (!projects.includes(scoped.project)) {
        throw new Error(
          `${variable}: "${entry}" names the project "${scoped.project}", which is not one of ` +
            `KB_GITLAB_PROJECTS (${projects.join(', ')})`,
        )
      }
      out[scoped.project] ??= { ingested: [], excluded: [] }
      out[scoped.project][kind].push(scoped.path)
    }
  }
  add('KB_GITLAB_INGEST_PATHS', 'ingested')
  add('KB_GITLAB_EXCLUDE_PATHS', 'excluded')
  return out
}

// The declaration that governs one project: its own when it has one, the shared one otherwise.
export function declarationOf(
  project: string,
  shared: PathDeclaration,
  perProject: Record<string, PathDeclaration> | undefined,
): PathDeclaration {
  return perProject?.[project] ?? shared
}

/**
 * Whether a repository-relative path may be ingested under `declaration`.
 *
 * Excluded wins over ingested, always. That is the direction that fails closed: a page named by both
 * lists is a page somebody declared as "never a wiki page" (`docs/README.md` section 12), and an
 * ingest glob written later, or widened later, must not quietly take that back.
 */
export function pathAllowed(path: string, declaration: PathDeclaration): boolean {
  const target = normalize(path)

  // Anything that is not a plain relative path is refused rather than matched. A blank string is not
  // a file, and a `..` segment names a file the declaration never saw: `docs/design/../plans/x.md`
  // sits outside `docs/plans/**` as a STRING while being inside it as a file, so string matching
  // alone would answer "allowed" for an excluded page. A GitLab tree carries no such entry today, so
  // the guard costs nothing; the day one does appear is the wrong day to find out it is missing.
  if (target === '' || target.split('/').includes('..')) {
    return false
  }

  if (declaration.excluded.some((entry) => covers(entry, target))) {
    return false
  }
  // Nothing declared as ingested allows everything the exclusions leave (see `PathDeclaration`).
  if (declaration.ingested.length === 0) {
    return true
  }
  return declaration.ingested.some((entry) => covers(entry, target))
}

// Whether the set of paths a declared entry stands for contains `path`. This is the SAME glob
// vocabulary the declaration is written in and the same one `knowledge-layers.spec.ts` models in its
// `covers()` helper (a trailing `/` and `**` cover everything below, `*` covers one path segment), so
// the declaration in `docs/README.md` and its enforcement here read alike and a person maintaining
// the tables does not have to hold two dialects in mind.
//
// Every other regular-expression metacharacter stays a literal, `?` included: it is not part of the
// vocabulary, and an unescaped one would turn into a quantifier and make an ingest entry stand for
// MORE paths than it declares, which is the fail-open direction.
function covers(declaredPath: string, path: string): boolean {
  const declared = normalize(declaredPath)
  const entry = declared.endsWith('/') ? `${declared}**` : declared
  const pattern = entry.replace(/\*\*|\*|[.+?^${}()|[\]\\]/g, (token) => {
    if (token === '**') {
      return '.*'
    }
    if (token === '*') {
      return '[^/]*'
    }
    return `\\${token}`
  })
  return new RegExp(`^${pattern}$`).test(path)
}

// Matching happens on forward slashes, and a leading `./` or `/` is not part of what the declaration
// names: `docs/design/**`, `./docs/design/**` and `/docs/design/**` are one declaration. Applied to
// both sides so the two always meet in the same form.
function normalize(path: string): string {
  return path.trim().replace(/^(?:\.\/|\/)+/, '')
}

function splitPaths(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
}
