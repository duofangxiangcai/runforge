import type { CodePath } from '../../kb/front-matter'

// Front matter names REPOSITORIES, the code-reading surface takes DIRECTORIES, and this file is the
// only place that knows the map between them. A page writes `code-paths: ['sampleapp-core:src/**']`,
// where `sampleapp-core` is a name a person typed (`front-matter.ts`), while `generateInWorkspace` and
// `CODE_SEARCH_ROOTS` deal in one absolute existing directory (`answer/code-search-config.ts`).
// Treating the two as one namespace works on exactly those deployments where somebody happened to
// check the repository out under its own name, and fails silently on every other one: the analysis
// would read a directory that does not exist, or read nothing and report that the topic is absent.
//
// Pure, and the roots are handed in rather than read from configuration, so a caller can be tested
// against a fixed estate.

export interface RepositoryScope {
  // The directories to read, in the order the page names their repositories.
  roots: string[]
  // The repository names no configured root answered to, spelled as the page spells them. Carried
  // rather than dropped because it is the one thing a person can act on: the page names a
  // repository this deployment has never been pointed at.
  unresolved: string[]
  // True when nothing resolved and every configured root was taken instead. **The degenerate case
  // is explicit, and that is the point of the field.** Reading every registered repository is the
  // honest answer to "which repositories hold this topic" when the pages name none that this
  // deployment knows, and it is a different answer from "these two repositories hold it". A caller
  // that cannot tell them apart would report a targeted analysis it never ran.
  fellBack: boolean
}

// Both separators, because the configured roots are absolute paths of whichever host the backend
// runs on and that host is Linux in production and Windows on a developer box; `code-search-config`
// splits on both for the same reason. A trailing separator yields the directory name rather than an
// empty one.
export function repositoryNameOf(root: string): string {
  const segments = root.split(/[\\/]+/).filter((segment) => segment !== '')
  return segments.at(-1) ?? ''
}

// Case folded on both sides: the repository name is prose out of a page and the directory name is a
// path on disk, and a Windows path is case-insensitive anyway, so `SampleApp-Core` and `sampleapp-core`
// are one repository. Trimmed for the same reason a page's own parser trims (`readCodePath`).
const fold = (value: string): string => value.trim().toLowerCase()

/**
 * Resolves the repository names a page records to the directories this deployment may read.
 *
 * Order is the order of `codePaths`, not of `roots`: the page says which repository the topic lives
 * in first, and that is the one worth reading first.
 */
export function repositoriesOf(codePaths: CodePath[], roots: readonly string[]): RepositoryScope {
  const rootsByName = new Map<string, string[]>()
  for (const root of roots) {
    const key = fold(repositoryNameOf(root))
    rootsByName.set(key, [...(rootsByName.get(key) ?? []), root])
  }

  const resolved: string[] = []
  const unresolved: string[] = []
  const seen = new Set<string>()
  for (const { repo } of codePaths) {
    const name = repo.trim()
    const key = fold(name)
    // An empty name cannot match a directory and is not worth reporting: the page's own parser
    // drops such an entry before it becomes a `CodePath` at all.
    if (key === '' || seen.has(key)) {
      continue
    }
    seen.add(key)
    const matches = rootsByName.get(key)
    if (matches === undefined) {
      unresolved.push(name)
      continue
    }
    for (const match of matches) {
      if (!resolved.includes(match)) {
        resolved.push(match)
      }
    }
  }

  if (resolved.length > 0) {
    return { roots: resolved, unresolved, fellBack: false }
  }
  // The degenerate case, stated rather than implied. With no configured root it answers an empty
  // list, and the caller then reports `unavailable`, the one of the three refusals that sends an
  // operator to a setting: an analysis over no directory would produce no notes, and notes are what
  // a page gets written from.
  return { roots: [...roots], unresolved, fellBack: true }
}

/**
 * The globs a page records for one root, in the order the page writes them. Empty for a root the
 * page never named, which is the normal state of every root the fallback picked up.
 */
export function globsFor(codePaths: CodePath[], root: string): string[] {
  const key = fold(repositoryNameOf(root))
  const globs: string[] = []
  for (const path of codePaths) {
    const glob = path.glob.trim()
    if (fold(path.repo) === key && glob !== '' && !globs.includes(glob)) {
      globs.push(glob)
    }
  }
  return globs
}
