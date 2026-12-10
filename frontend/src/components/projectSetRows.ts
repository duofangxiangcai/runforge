import type { ProjectLine, ProjectRepositorySetView } from '@/stores/projects'

// The pure half of the project page's repository-set section (design record 2026-11-04, §4.1):
// the repository picker's options, the repositories grouped by namespace and the line-by-repository
// ref grid. Kept apart from the SFC so
// the rules are specced without mounting Ui.

// Type aliases, not interfaces: Ui's option and row types carry an index signature.
export type RepoOption = {
  label: string
  value: string
}

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

/**
 * The repository picker's options: the repositories with an active forge binding first (a write
 * repository needs one), then what the GitLab lookup found, each once, the set's own members left
 * out. `bound` names the binding registry's keys; `found` the lookup's project paths.
 */
export function repoOptions(
  bound: readonly string[],
  found: readonly { path: string; name: string }[],
  members: readonly string[],
  boundLabel: (repo: string) => string,
): RepoOption[] {
  const out: RepoOption[] = []
  const taken = (repo: string) =>
    members.some((m) => same(m, repo)) || out.some((o) => same(o.value, repo))
  for (const repo of bound) if (!taken(repo)) out.push({ label: boundLabel(repo), value: repo })
  for (const f of found) if (!taken(f.path)) out.push({ label: f.path, value: f.path })
  return out
}

/** One row of the ref grid: a repository and its branch on each line, `null` where none is set. */
export type RefRow = {
  repo: string
  role: 'write' | 'read'
  anchor: boolean
  bound: boolean
  refs: Record<string, string | null>
}

export function refRows(view: ProjectRepositorySetView): RefRow[] {
  return view.repositories.map((r) => ({
    repo: r.repo,
    role: r.role,
    anchor: r.anchor,
    bound: r.bound,
    refs: Object.fromEntries(
      view.set.lines.map((l) => [l.line, l.refs[r.repo.toLowerCase()] ?? null]),
    ),
  }))
}

/** The refs a line form starts from: one entry per repository of the set, empty where none. */
export function lineDraft(
  view: ProjectRepositorySetView,
  line: ProjectLine | null,
): Record<string, string> {
  return Object.fromEntries(
    view.repositories.map((r) => [r.repo, line?.refs[r.repo.toLowerCase()] ?? '']),
  )
}

/** What a line form sends: the trimmed refs, an empty one meaning the target-ref map decides. */
export function lineRefs(draft: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(draft).map(([repo, ref]) => [repo, (ref ?? '').trim()]))
}

// --- namespaces (addendum 2026-11-05 "entering many repositories", E5) ---------------------------

/**
 * A repository path's namespace and name: the path without its last segment, and that segment.
 * `bitbucket/PSA/person` is `person` in `bitbucket/PSA`; a path without a slash has an empty
 * namespace.
 */
export function splitRepoPath(repo: string): { namespace: string; name: string } {
  const cut = repo.lastIndexOf('/')
  return cut < 0
    ? { namespace: '', name: repo }
    : { namespace: repo.slice(0, cut), name: repo.slice(cut + 1) }
}

/**
 * Orders names regardless of case; two names that differ only in case keep a fixed order. The one
 * name order of the repository set and the scan dialog.
 */
export function byName(a: string, b: string): number {
  const x = a.toLowerCase()
  const y = b.toLowerCase()
  if (x !== y) return x < y ? -1 : 1
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * One namespace of the set: `key` is the namespace in lower case (GitLab paths ignore case), the
 * label `namespace` is spelled as its first repository spells it, empty for paths without a slash.
 */
export type NamespaceGroup<T> = {
  key: string
  namespace: string
  repositories: T[]
}

/**
 * The set grouped by namespace: groups sorted by namespace, the repositories inside a group by
 * path, both regardless of case. The rows are passed through as they are, so the anchor and every
 * other flag stay on their row. The empty namespace, if any, sorts first.
 */
export function groupByNamespace<T extends { repo: string }>(
  repos: readonly T[],
): NamespaceGroup<T>[] {
  const groups = new Map<string, NamespaceGroup<T>>()
  for (const r of [...repos].sort((a, b) => byName(a.repo, b.repo))) {
    const { namespace } = splitRepoPath(r.repo)
    const key = namespace.toLowerCase()
    const group = groups.get(key)
    if (group) group.repositories.push(r)
    else groups.set(key, { key, namespace, repositories: [r] })
  }
  return [...groups.values()].sort((a, b) => byName(a.key, b.key))
}
