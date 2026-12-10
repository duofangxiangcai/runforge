// Test-only helper that builds a throw-away git repository which cannot see the host's git config.
//
// Every fixture used to run a bare `git init` and a `git config user.name` of its own, against
// whatever `~/.gitconfig` and `/etc/gitconfig` the machine had. That fails both ways: on a machine
// with a global `user.name` the fixture commits as the developer (or inherits `commit.gpgsign`,
// hooks paths, `init.templateDir`), and on a machine with none the first commit dies with "Please
// tell me who you are". Pointing GIT_CONFIG_GLOBAL at an empty file and setting GIT_CONFIG_NOSYSTEM
// removes both config layers, so the only identity in play is the one written into the repo here.
//
// The base is the backend's child-env allowlist (`harnessChildEnv`), never a spread of `process.env`:
// `git-run.spec.ts` fails any non-test file under src/ that spreads the ambient environment into a
// child, and a fixture child has no more need of the runner's secrets than a production one.
//
// Code UNDER TEST that spawns git inherits `process.env`, not the env of this helper. Such a suite
// passes `fixture.env` to the code (or merges it into the spawn options) so the code under test is
// isolated too.
//
// `scripts/lib/test-fixtures.js` (`isolatedGitEnv`, `gitFixture`) is the scripts-side twin, and it
// differs on purpose: node:test runs each test file in a process of its own, so that one writes
// `process.env` directly, while jest hands a spec a sandboxed copy of it (see `workerProcessEnv`).
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { harnessChildEnv } from '../kb/write/git-run'
import { tempDir } from './temp-dir'
import { workerProcessEnv } from './worker-env'

export interface GitFixture {
  /** Working tree root. */
  readonly dir: string
  /** Environment with host config layers disabled; hand it to any child process that runs git. */
  readonly env: NodeJS.ProcessEnv
  /** Runs `git <args>` in `dir` (or `cwd`) under `env` and returns trimmed stdout. */
  git(args: readonly string[], cwd?: string): string
  /** Writes `relPath` (creating parents), stages everything and commits; returns the new sha. */
  commitFile(relPath: string, content: string, message?: string): string
}

export const FIXTURE_USER_NAME = 'Fixture User'
export const FIXTURE_USER_EMAIL = 'fixture@example.invalid'

// A runner's GIT_DIR / GIT_WORK_TREE / identity variables would redirect or override the fixture.
const REDIRECTING = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
]

/** The isolating environment on its own, for suites that only need to run git in a directory they own. */
export function isolatedGitEnv(): NodeJS.ProcessEnv {
  const empty = path.join(tempDir('workbench-gitcfg-'), 'gitconfig')
  fs.writeFileSync(empty, '')
  const env: NodeJS.ProcessEnv = {
    ...harnessChildEnv(),
    GIT_CONFIG_GLOBAL: empty,
    GIT_CONFIG_NOSYSTEM: '1',
  }
  for (const key of REDIRECTING) delete env[key]
  return env
}

export function gitFixture(opts: { branch?: string } = {}): GitFixture {
  const env = isolatedGitEnv()
  const dir = tempDir('workbench-git-')
  const run = (args: readonly string[], cwd: string = dir): string =>
    execFileSync('git', [...args], {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()

  run(['init', '--initial-branch', opts.branch ?? 'main'])
  run(['config', 'user.name', FIXTURE_USER_NAME])
  run(['config', 'user.email', FIXTURE_USER_EMAIL])
  run(['config', 'commit.gpgsign', 'false'])

  return {
    dir,
    env,
    git: run,
    commitFile(relPath, content, message = `add ${relPath}`) {
      const abs = path.join(dir, relPath)
      fs.mkdirSync(path.dirname(abs), { recursive: true })
      fs.writeFileSync(abs, content)
      run(['add', '--all'])
      run(['commit', '--message', message])
      return run(['rev-parse', 'HEAD'])
    },
  }
}

/** A repository to run git in: a `GitFixture`, or any directory, with the env its git calls get. */
export interface GitRepoDir {
  readonly dir: string
  /** Omitted: git inherits the environment, as a child spawned without an `env` option does. */
  readonly env?: NodeJS.ProcessEnv
}

const SYMLINK_MODE = '120000'

/**
 * Stages each of `links` (path to link text) as a symlink entry, mode 120000 with a blob holding
 * the link text, straight into the index of `repo`. That is the entry `git add` of a real symlink
 * makes, built without a filesystem symlink, which Windows only creates with a privilege. The work
 * tree gets no file, so call it after any `git add --all`, which would stage the missing file as a
 * deletion. Throws unless the index then holds every link as a symlink, so a test that checks a
 * symlink is left out cannot pass vacuously.
 */
export function stageSymlinks(repo: GitRepoDir, links: Readonly<Record<string, string>>): void {
  const paths = Object.keys(links)
  if (paths.length === 0) return
  for (const [linkPath, target] of Object.entries(links)) {
    const blob = gitIn(repo, ['hash-object', '-w', '--stdin'], target).trim()
    gitIn(repo, ['update-index', '--add', '--cacheinfo', `${SYMLINK_MODE},${blob},${linkPath}`])
  }
  assertSymlinks(gitIn(repo, ['ls-files', '--stage', '-z', '--', ...paths]), paths, 'index')
}

/**
 * `stageSymlinks`, then a commit of the index with `message`; answers the new commit's sha. Throws
 * unless that commit holds every link as a symlink.
 */
export function commitSymlinks(
  repo: GitRepoDir,
  links: Readonly<Record<string, string>>,
  message = 'add symlinks',
): string {
  stageSymlinks(repo, links)
  gitIn(repo, ['commit', '--quiet', '--message', message])
  const sha = gitIn(repo, ['rev-parse', 'HEAD']).trim()
  const paths = Object.keys(links)
  assertSymlinks(gitIn(repo, ['ls-tree', '-r', '-z', sha, '--', ...paths]), paths, `commit ${sha}`)
  return sha
}

function gitIn(repo: GitRepoDir, args: readonly string[], input?: string): string {
  return execFileSync('git', ['--literal-pathspecs', ...args], {
    cwd: repo.dir,
    env: repo.env,
    input,
    encoding: 'utf8',
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  })
}

// `listing` is NUL-separated `ls-files --stage` or `ls-tree` output; both start an entry with its
// mode and end it with a tab and the path.
function assertSymlinks(listing: string, paths: readonly string[], where: string): void {
  const modes = new Map<string, string>()
  for (const entry of listing.split('\0').filter(Boolean)) {
    modes.set(entry.slice(entry.indexOf('\t') + 1), entry.slice(0, entry.indexOf(' ')))
  }
  const missing = paths.filter((p) => modes.get(p) !== SYMLINK_MODE)
  if (missing.length > 0) {
    throw new Error(
      `not a symlink entry (mode ${SYMLINK_MODE}) in the ${where}: ${missing.join(', ')}`,
    )
  }
}

/**
 * Isolates every git the current test file spawns, including git run by the code under test, by
 * applying `isolatedGitEnv()` from a `beforeAll` until the matching `afterAll`. It writes both the
 * spec's `process.env` (what code under test reads to build a child env, e.g. `harnessChildEnv`)
 * and the worker's real environment (what a child spawned without an explicit `env` inherits), and
 * restores both afterwards. A jest worker runs one test file at a time, so nothing leaks into other
 * files. For suites that build fixtures with their own `execFileSync('git', ...)` calls and carry
 * their own identity (`-c user.name=...`): they only need the host's config layers out of the way,
 * not a fixture object. Call it at the top level of the spec or inside a `describe`. Git must not be
 * spawned at collection time (module top level or a describe body), because that runs before any hook.
 */
export function isolateProcessGitEnv(): void {
  const keys = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', ...REDIRECTING]
  const targets = (): NodeJS.ProcessEnv[] => {
    const worker = workerProcessEnv()
    return worker === process.env ? [process.env] : [process.env, worker]
  }
  const saved = new Map<NodeJS.ProcessEnv, Record<string, string | undefined>>()
  beforeAll(() => {
    const isolated = isolatedGitEnv()
    for (const env of targets()) {
      const before: Record<string, string | undefined> = {}
      for (const key of keys) {
        before[key] = env[key]
        if (isolated[key] === undefined) delete env[key]
        else env[key] = isolated[key]
      }
      saved.set(env, before)
    }
  })
  afterAll(() => {
    for (const [env, before] of saved) {
      for (const key of keys) {
        if (before[key] === undefined) delete env[key]
        else env[key] = before[key]
      }
    }
    saved.clear()
  })
}
