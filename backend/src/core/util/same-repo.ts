// A repository path, whatever the capitals: GitLab resolves a path either way, and a webhook or a
// listing names it as GitLab spells it (`bitbucket/PPA/sampleapp`) while a configured or typed one may
// not (`bitbucket/ppa/sampleapp`). These three are the one place that rule is written down.

/** The key a repository is looked up by in a map or set: the path in lower case. */
export function repoKey(repo: string): string {
  return repo.toLowerCase()
}

/** Whether two paths name the same repository. */
export function sameRepo(a: string, b: string): boolean {
  return repoKey(a) === repoKey(b)
}

/** Orders repositories by their path in lower case (code-unit order), for `Array.sort`. */
export function byRepo(a: string, b: string): number {
  const x = repoKey(a)
  const y = repoKey(b)
  return x < y ? -1 : x > y ? 1 : 0
}
