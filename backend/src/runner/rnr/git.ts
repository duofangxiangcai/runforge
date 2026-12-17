import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { matchesAiContributionTrailer } from '../../core/gitlab/ai-contribution-rule'
import { RUNNER_CONFIG } from './contract'
import { readAs, run, type AgentIds, type RunOut } from './proc'
import type { Timing } from './spool'
import { sha256Hex } from '../../core/util/sha256'

// Git as the runner uses it: clone / fetch only (G-EXT-1: the Unit branch leaves as a git bundle via
// STO, EXT pushes), tree hashes for the verdictKey, and the post-agent review of commits.

export const RUNNER_IDENTITY = [
  '-c',
  'user.name=workbench-runner',
  '-c',
  'user.email=runner@workbench.invalid',
]
export const CI_PATHS = ['.gitlab-ci.yml', 'ci/'] // JDG default ciPaths (I-3)
const RUNNER_TRAILER_VALUE = 'ai-auto'

// The worktree belongs to the Agent uid after hand-off, so git (as root) needs safe.directory; hooks and
// fsmonitor from the Agent-writable .git are never run by the runner's own git calls.
const GIT_ENV = (): NodeJS.ProcessEnv => ({
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GIT_ASKPASS: 'true',
  GIT_CONFIG_COUNT: '3',
  GIT_CONFIG_KEY_0: 'safe.directory',
  GIT_CONFIG_VALUE_0: '*',
  GIT_CONFIG_KEY_1: 'core.hooksPath',
  GIT_CONFIG_VALUE_1: '/dev/null',
  GIT_CONFIG_KEY_2: 'core.fsmonitor',
  GIT_CONFIG_VALUE_2: 'false',
})

// Once the worktree is handed to the Agent (runner.handToAgent), every git call runs as the Agent uid: an
// Agent-written .git/config (filters, merge drivers) then runs with the Agent's rights, never root's, so it
// cannot read /harness/token (D-13.1). Before hand-off (clone, integrate) git runs as the runner.
// ponytail: process-wide, one Runner per process (the Pod); pass ids per call if that ever changes.
let agentIds: AgentIds | undefined
export function gitRunsAs(ids: AgentIds | undefined): void {
  agentIds = ids
}
const asAgent = () =>
  agentIds
    ? { uid: agentIds.uid, gid: agentIds.gid, env: { ...GIT_ENV(), HOME: agentIds.home } }
    : { env: GIT_ENV() }

export function git(dir: string | null, args: string[], timeoutMs = 120_000): Promise<RunOut> {
  return run('git', dir ? ['-C', dir, ...args] : args, { ...asAgent(), timeoutMs })
}

export async function gitOk(dir: string, args: string[], timeoutMs?: number): Promise<string> {
  const r = await git(dir, args, timeoutMs)
  if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.trim().slice(-400)}`)
  return r.stdout.trim()
}

/** `scheme://user:token@host/path` -> `scheme://host/path` (old runner git-argv.ts). */
export function withoutUserinfo(url: string): string {
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i, '$1')
}

export type GitFailure =
  | 'core/runner:ref-missing'
  | 'core/runner:clone-auth-rejected'
  | 'core/runner:clone-transient'

const AUTH =
  /authentication failed|could not read username|http basic: access denied|returned error: 40[13]|403 forbidden|permission denied/i
const MISSING =
  /not found|does not appear to be a git repository|couldn't find remote ref|remote branch .* not found|returned error: 404|invalid refspec/i

/** Classifies a failed git network call (W1/W3): auth and missing are config, anything else transient. */
export function classifyGitError(stderr: string): GitFailure {
  if (AUTH.test(stderr)) return 'core/runner:clone-auth-rejected'
  if (MISSING.test(stderr)) return 'core/runner:ref-missing'
  return 'core/runner:clone-transient'
}

/** A git network call with the bounded transport retry (10 s, then 30 s; config errors never retried). */
export async function withGitRetry(
  call: () => Promise<RunOut>,
  timing: Timing,
): Promise<{ ok: true } | { ok: false; reason: GitFailure; detail: string }> {
  const waits = [...RUNNER_CONFIG.gitRetrySec]
  for (;;) {
    const r = await call()
    if (r.code === 0) return { ok: true }
    const reason = classifyGitError(r.stderr)
    const detail = withoutUserinfo(r.stderr.trim()).slice(-400)
    if (reason !== 'core/runner:clone-transient') return { ok: false, reason, detail }
    const wait = waits.shift()
    if (wait === undefined) return { ok: false, reason, detail }
    await timing.sleep(wait * 1000)
  }
}

/**
 * Clones the target ref with full history and checks out the Unit branch: the remote one when it exists
 * (an earlier Attempt pushed it), else a new one from the target. The credential in the clone URL is
 * removed from .git/config before anything else runs (old runner: JobRun 76 read it back).
 */
export async function cloneUnit(
  dir: string,
  repo: { cloneUrl: string; ref: string; targetRef: string; targetSha?: string },
  timing: Timing,
  opts: { unitMustExist: boolean; start?: { branch: string; sha: string } },
): Promise<
  | { ok: true; baseHead: string; targetHead: string }
  | { ok: false; reason: GitFailure; detail: string }
> {
  if (repo.ref === repo.targetRef)
    return { ok: false, reason: 'core/runner:ref-missing', detail: 'unit ref equals target ref' }
  const cloned = await withGitRetry(
    () => git(null, ['clone', '--quiet', '--branch', repo.targetRef, repo.cloneUrl, dir], 600_000),
    timing,
  )
  if (!cloned.ok) return cloned
  // The target head was pinned by VEX when the Attempt was created (attempt.ref_sha). The full clone has
  // the whole target history, so the pinned commit is present unless the branch was rewritten away.
  if (repo.targetSha) {
    const pinned = await git(dir, ['cat-file', '-e', `${repo.targetSha}^{commit}`])
    if (pinned.code !== 0)
      return {
        ok: false,
        reason: 'core/runner:ref-missing',
        detail: `pinned target sha ${repo.targetSha} not in ${repo.targetRef}`,
      }
  }
  const unit = await withGitRetry(
    () =>
      git(
        dir,
        ['fetch', '--quiet', 'origin', `+refs/heads/${repo.ref}:refs/remotes/origin/${repo.ref}`],
        300_000,
      ),
    timing,
  )
  const unitExists = unit.ok
  if (!unit.ok && unit.reason !== 'core/runner:ref-missing') return unit
  if (!unitExists && opts.unitMustExist)
    return {
      ok: false,
      reason: 'core/runner:ref-missing',
      detail: `unit branch ${repo.ref} missing`,
    }
  // A new Unit branch starts at the change under test when there is one (S3: tests on top of the change head);
  // otherwise at the pinned target sha (or the target branch tip when nothing was pinned).
  let startAt = repo.targetSha ?? `origin/${repo.targetRef}`
  if (!unitExists && opts.start) {
    const s = opts.start
    const f = await withGitRetry(
      () =>
        git(
          dir,
          ['fetch', '--quiet', 'origin', `+refs/heads/${s.branch}:refs/remotes/origin/${s.branch}`],
          300_000,
        ),
      timing,
    )
    if (!f.ok) return f
    if ((await git(dir, ['cat-file', '-e', `${s.sha}^{commit}`])).code !== 0) {
      return {
        ok: false,
        reason: 'core/runner:ref-missing',
        detail: `change head ${s.sha} not on ${s.branch}`,
      }
    }
    startAt = s.sha
  }
  await gitOk(dir, ['remote', 'set-url', 'origin', withoutUserinfo(repo.cloneUrl)])
  await gitOk(dir, [
    'checkout',
    '--quiet',
    '-B',
    repo.ref,
    unitExists ? `origin/${repo.ref}` : startAt,
  ])
  const targetHead =
    repo.targetSha ?? (await gitOk(dir, ['rev-parse', `origin/${repo.targetRef}`]))
  return { ok: true, baseHead: await gitOk(dir, ['rev-parse', 'HEAD']), targetHead }
}

/** `.harness/` and installed deps never become part of a commit (inv 2, K-056, K-091). */
export function excludeHarnessFiles(dir: string): void {
  mkdirSync(join(dir, '.git/info'), { recursive: true })
  appendFileSync(join(dir, '.git/info/exclude'), '\n/.harness/\nnode_modules/\n')
}

/** Commits on the Unit branch since `baseHead`. */
export async function commitCount(dir: string, baseHead: string): Promise<number> {
  return Number(await gitOk(dir, ['rev-list', '--count', `${baseHead}..HEAD`])) || 0
}

/**
 * Post-agent review (inv 2, inv 12): an Agent may have force-added `.harness/` or deps, or disabled the
 * commit-msg hook. Harness files are removed in a runner commit; commits without the trailer are
 * reported as evidence (EXT normalises authors and trailers on push, K-130; identity is never read from
 * a trailer).
 */
export async function reviewCommits(
  dir: string,
  baseHead: string,
): Promise<{ strippedHarness: boolean; missingTrailer: string[] }> {
  const leaked = await gitOk(dir, [
    'diff',
    '--name-only',
    baseHead,
    'HEAD',
    '--',
    '.harness',
    'node_modules',
  ])
  let strippedHarness = false
  if (leaked) {
    await gitOk(dir, [
      'rm',
      '-r',
      '--cached',
      '--quiet',
      '--ignore-unmatch',
      '--',
      '.harness',
      'node_modules',
    ])
    await gitOk(dir, [
      ...RUNNER_IDENTITY,
      'commit',
      '--quiet',
      '--no-verify',
      '-m',
      `chore(harness): drop harness files from the unit branch\n\nAI-Contribution: ${RUNNER_TRAILER_VALUE}\n`,
    ])
    strippedHarness = true
  }
  const log = await gitOk(dir, ['log', '--no-merges', '--format=%H%x00%B%x1e', `${baseHead}..HEAD`])
  const missingTrailer = log
    .split('\x1e')
    .map((e) => e.trim())
    .filter(Boolean)
    .map((e) => e.split('\x00'))
    .filter(([, body]) => !matchesAiContributionTrailer(body ?? ''))
    .map(([sha]) => sha)
  return { strippedHarness, missingTrailer }
}

/**
 * Writes the Unit branch as a git bundle (commits since base; the head commit alone when there are none).
 * After hand-off `file` must be in a directory the Agent uid can write; it is read back with its rights.
 */
export async function writeBundle(
  dir: string,
  ref: string,
  baseHead: string,
  file: string,
): Promise<{ head: string; commits: number; digest: string; bytes: Buffer }> {
  const head = await gitOk(dir, ['rev-parse', 'HEAD'])
  const commits = await commitCount(dir, baseHead)
  const range = commits > 0 ? [`refs/heads/${ref}`, `^${baseHead}`] : [`refs/heads/${ref}`, '-1']
  await gitOk(dir, ['bundle', 'create', '--quiet', file, ...range], 300_000)
  const bytes = await readAs(file, agentIds)
  return { head, commits, digest: sha256Hex(bytes), bytes }
}

/** Tree hashes for the verdictKey (JDG): the whole tree and the code tree without ciPaths. */
export async function treeHashes(
  dir: string,
  rev: string,
): Promise<{ whole: string; codeNoCi: string }> {
  const whole = await gitOk(dir, ['rev-parse', `${rev}^{tree}`])
  const listing = await gitOk(dir, ['ls-tree', '-r', '--full-tree', rev])
  const code = listing
    .split('\n')
    .filter((l) => {
      const path = l.slice(l.indexOf('\t') + 1)
      return !CI_PATHS.some((p) => (p.endsWith('/') ? path.startsWith(p) : path === p))
    })
    .join('\n')
  return { whole, codeNoCi: createHash('sha1').update(code).digest('hex') }
}

/** Reads one file at a ref; null when absent. */
export async function showFile(dir: string, rev: string, path: string): Promise<Buffer | null> {
  const r = await run('git', ['-C', dir, 'cat-file', 'blob', `${rev}:${path}`], {
    ...asAgent(),
    maxBytes: 64 * 1024 * 1024,
  })
  return r.code === 0 ? Buffer.from(r.stdout, 'utf8') : null
}
