import { noRepoPrograms, runGitProcess, type GitRun } from '../write/git-run'

// What the freshness scan asks of a code checkout: whether the files a page records still exist at
// HEAD, and whether the code moved after the page was last edited. A port so the scan is tested
// without a repository and the real thing is tested against a real one.
export interface GitProbe {
  /** The tracked files at HEAD that `glob` matches. Empty means "none", and a failure rejects. */
  filesMatching(root: string, glob: string): Promise<string[]>
  /** How many commits reachable from HEAD touched `glob` after `sinceIso`. */
  commitsSince(root: string, glob: string, sinceIso: string): Promise<number>
}

// A glob comes out of a wiki page, which is text somebody wrote. It is handed to git as a pathspec
// after `--`, so it cannot become an option, but a pathspec has its own magic: a leading `:(...)`
// would change how git reads it, and `..` or an absolute path reaches outside the checkout. All of
// them are refused here, before git is asked, so the scan reports them as unreadable references.
export function isSafeGlob(glob: string): boolean {
  if (glob === '' || glob.includes('\0') || glob.startsWith('/') || glob.startsWith(':'))
    return false
  return !glob.split(/[\\/]+/).includes('..')
}

// Local checkouts, no fetch: the answer is "as of the HEAD this deployment has", and a fetch would
// need credentials the scan has no business holding. A checkout nobody updates reports old news.
// ponytail: no fetch; add a read-only fetch if the roots turn out to go stale in practice.
export class GitCliProbe implements GitProbe {
  constructor(private readonly run: GitRun = runGitProcess) {}

  async filesMatching(root: string, glob: string): Promise<string[]> {
    this.require(glob)
    // `ls-files` reads the index. Without a commit it lists whatever is staged, or nothing, and
    // either would read as "the files are gone"; say that the checkout cannot answer instead.
    try {
      await this.run(noRepoPrograms(['rev-parse', '--verify', '-q', 'HEAD']), { cwd: root })
    } catch {
      throw new Error('the checkout has no commit at HEAD')
    }
    const out = await this.run(noRepoPrograms(['ls-files', '-z', '--', `:(glob)${glob}`]), {
      cwd: root,
    })
    return out.split('\0').filter((file) => file !== '')
  }

  async commitsSince(root: string, glob: string, sinceIso: string): Promise<number> {
    this.require(glob)
    const since = new Date(sinceIso)
    if (Number.isNaN(since.getTime())) throw new Error(`"${sinceIso}" is not a date`)
    const out = await this.run(
      noRepoPrograms([
        'rev-list',
        '--count',
        `--since=${since.toISOString()}`,
        'HEAD',
        '--',
        `:(glob)${glob}`,
      ]),
      { cwd: root },
    )
    return Number.parseInt(out.trim(), 10) || 0
  }

  private require(glob: string): void {
    if (!isSafeGlob(glob)) throw new Error(`"${glob}" is not a repository-relative glob`)
  }
}
