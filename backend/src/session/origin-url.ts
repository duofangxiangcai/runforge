// The resolution key is the ORIGIN URL of the working directory, never a mapping of the local path,
// "because the local layout is arbitrary" (`UC-KNOW-13`). This module is the whole of what turns
// one into a wiki name, and it is pure so that the decision is testable without a git repository.

// Both shapes git hands back, and a trailing slash from either:
//
//   https://gitlab.example.com/workbench-demo/ai-workbench.git
//   git@gitlab.example.com:workbench-demo/ai-workbench.git
//
// **The answer is the whole project path, group included** — `workbench-demo/ai-workbench`, not
// `ai-workbench`. That is what a wiki is called: `write-corpus.ts` says so where it explains why it
// matches a requested wiki's prefix rather than splitting an id at its first slash ("a wiki is a
// GitLab project path, so it can itself contain a slash"), and `gitlab-wiki-source-reader.ts`
// settled it by ingesting one — `KB_GITLAB_WIKIS: 'workbench-demo/general-wiki'` produces
// `wiki:workbench-demo/general-wiki/memory.md`.
//
// This function answered the last segment until 2026-09-15, which was a guess taken while no reader
// existed to check it against. Under that guess every lookup missed, and a miss is reported as an
// undocumented project — a failure with nothing to diagnose, which is why it was recorded as an
// open question rather than left as a convention.
// One character of the trailing run a URL is trimmed of: slashes and whitespace, in any mix. Tested
// per character from the end: a `/[/\s]+$/` regex is quadratic on a long run of them mid-string.
const TRAILING_CHAR = /[/\s]/
const GIT_SUFFIX = /\.git$/

/**
 * The wiki name a working directory's origin URL resolves to, or `null` when the URL names none.
 *
 * `null` rather than a guess: an undocumented project gets no injection at all (`UC-KNOW-13`), and
 * a guessed wiki name would instead produce a lookup that misses and a session that cannot tell
 * "this project has no memory page" from "we looked in the wrong place".
 */
export function wikiOfOriginUrl(originUrl: string | undefined | null): string | null {
  if (typeof originUrl !== 'string') return null
  const trimmed = stripTrailing(originUrl.trim())
  if (trimmed === '') return null

  // The path, and only the path. Splitting on the last separator would read `https://host/` as the
  // project `host`: the trailing slash that says "there is no path here" has already been trimmed,
  // and what is left ends at the authority. So the authority is removed first, and a remote with
  // nothing after it resolves to nothing.
  let repositoryPath: string
  const scheme = trimmed.indexOf('://')
  if (scheme !== -1) {
    const afterAuthority = trimmed.slice(scheme + 3)
    const firstSlash = afterAuthority.indexOf('/')
    if (firstSlash === -1) return null
    repositoryPath = afterAuthority.slice(firstSlash + 1)
  } else {
    // The SSH form separates host from path with a colon: `git@host:group/project.git`. A remote
    // carrying neither a scheme nor a colon is not one this can resolve.
    const colon = trimmed.indexOf(':')
    if (colon === -1) return null
    repositoryPath = trimmed.slice(colon + 1)
  }

  const project = repositoryPath.replace(GIT_SUFFIX, '')
  // A path that is empty, or that carries a traversal segment, names no wiki. `..` would otherwise
  // reach `wikiDocumentId` and build an id for a page of a wiki nobody has.
  if (project === '') return null
  if (project.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return null
  }
  return project
}

function stripTrailing(value: string): string {
  let end = value.length
  while (end > 0 && TRAILING_CHAR.test(value[end - 1])) end--
  return value.slice(0, end)
}
