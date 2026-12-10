import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Writable } from 'node:stream'
import { promisify } from 'node:util'

// The one seam to git for the whole write path (`WP-39.6`). A wiki IS a git repository, which the
// corpus states itself (`know-knowledge-and-context-architecture.md:233`), so both halves of this
// package talk to git: the fetch-only agent workspace (`git-workspace.ts`, D1) and the writer that
// pushes under a grant (`gitlab-wiki-writer.ts`, D6).
//
// This file exists because those two carried their own copy of ALL of the plumbing below: the
// process runner, the deadline, the timeout budgets, the credential environment, the redactor, the
// failure text and the name guard. Two copies of a credential redactor is the worst possible thing
// to have two copies of: the day one of them learns a new place a token can appear, the other keeps
// leaking it, and nothing goes red. This repository has already paid for a duplicated parser once
// (`fix/duplicate-plan-parsers`, merged in 150c7956), which is why the second copy was extracted
// rather than kept in sync by discipline.
//
// The two callers hold DIFFERENT credentials and that difference is the reason this file is a set of
// functions rather than a base class: the workspace holds a read token that cannot push, and the
// writer holds the one push credential in the deployment (plan decision 1: the server holds the
// secret, no session and no hook holds anything). What is shared is how a credential is carried and
// how it is kept out of everything a person can read; what is NOT shared is which secret that is.
//
// One property outranks everything else here, and it is the same one the corpus asks for at
// `know-knowledge-and-context-architecture.md:239-243` (the credential is granted for one write and
// the session does not hold it afterwards), applied to the layer closest to the process:
//
//   * the credential travels in the ENVIRONMENT of the one call that needs it, never in a URL
//     (which git persists into `.git/config`) and never in argv (which is readable machine wide);
//   * every text that leaves this layer is redacted, because git echoes a config value back and the
//     log gets pasted into a job run;
//   * the environment a child gets is an ALLOWLIST rather than this process's own, because two
//     of these calls run inside a directory the agent may write to, and a git configuration file
//     there names programs git then runs (`gitChildEnv`, and the blocker it closes). The two config
//     files the HOST owns, the machine-wide one and the per-user one the allowlist's `HOME` leads to,
//     are switched off in the same place and for the same reason;
//   * and no file in that directory becomes a program at all: `NO_REPO_PROGRAM_ARGS` puts
//     `core.hooksPath` and `core.fsmonitor` out of the repository's reach on every call. That one is
//     not a refinement of the allowlist but the thing the allowlist was WRONGLY credited with, and
//     the paragraph at `gitChildEnv` says exactly how it was measured.
//
// Everything rests on one gate for every writer (`:785-787`), and a leaked credential is a writer
// that never passes the gate at all. So this is a gate file, and every function in it is written so
// that the way it fails is closed.

// ---------------------------------------------------------------------------------------------
// The seam itself
// ---------------------------------------------------------------------------------------------

// Injectable for the failure paths that are awkward to produce with a real git, and it is declared
// HERE rather than in either caller so the two of them stop declaring it separately: a test double
// that satisfies one and not the other would be two seams wearing one name.
//
// `opts.env` carries what THIS call adds to the environment, not a whole environment: the default
// runner merges it over the ALLOWLIST of `gitChildEnv` below (never over `process.env`), so a call
// site cannot accidentally drop `PATH` and the additions stay inspectable in one place.
export type GitRun = (
  args: string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv },
) => Promise<string>

// Every git call is bounded. `GIT_TERMINAL_PROMPT=0` turns a credential prompt into an error, but it
// does nothing about a network hang: when TCP to the wiki host is blackholed, git waits forever, and
// this runs on a request path. The two budgets are the ones `core/docs/docs-repo.ts:49-52` uses, for
// the reason given there: if a LOCAL git has not come back after 15 seconds, the problem is not the
// network.
export const NETWORK_MS = 60_000
export const LOCAL_MS = 15_000

// `execFile`'s own timeout only reaches the child. `git clone` and `git push` start a remote helper
// as a grandchild, and a grandchild that inherited the pipes can keep the promise alive past that
// timeout, so there is one more cut-off outside it with just enough grace that the child is always
// the one killed first (the lesson `docs-repo.ts:41-46` records).
export const KILL_GRACE_MS = 5_000

// A patch is the whole draft, and `execFile`'s 1 MB default would turn a large but legitimate draft
// into a git failure. A ceiling stays, so a runaway diff cannot exhaust the process instead.
export const MAX_OUTPUT_BYTES = 32 * 1024 * 1024

// The subcommands that go over the network. This is the UNION of what the two callers run remotely,
// not a choice between the two lists this file replaces: the workspace clones and fetches, the
// writer clones, pushes and reads the remote head with `ls-remote`. A union leaves both callers on
// exactly the budget they had before the extraction, and it is what keeps a third caller from
// inheriting a 15 second budget for a network call by accident.
const NETWORK_SUBCOMMANDS = new Set(['clone', 'fetch', 'push', 'ls-remote'])

const execGit = promisify(execFile)

// The subcommand, read off the POSITION rather than by looking for the word anywhere in the array: a
// branch name or a config value can be the word "fetch", and a timeout budget picked from a value is
// a budget picked from input. The four options listed are git's global ones that consume the next
// argument, so the loop steps over their values rather than reading one as the subcommand.
export function subcommandOf(args: string[]): string | undefined {
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at]
    if (!arg.startsWith('-')) {
      return arg
    }
    if (arg === '-c' || arg === '-C' || arg === '--git-dir' || arg === '--work-tree') {
      at += 1
    }
  }
  return undefined
}

// Exported so the budget is one decision with one test, rather than a conditional repeated in every
// runner somebody writes later.
export function budgetMsFor(args: string[]): number {
  const subcommand = subcommandOf(args)
  return subcommand !== undefined && NETWORK_SUBCOMMANDS.has(subcommand) ? NETWORK_MS : LOCAL_MS
}

// The outer cut-off. `what` is the subcommand, and it is in the message because both callers funnel
// several calls through one runner: "git timed out" alone leaves whoever reads the log unable to
// tell a hung fetch from a hung diff, which are an unreachable wiki and a broken working tree.
export function withDeadline<T>(
  work: Promise<T>,
  ms: number,
  what?: string,
  // A caller that classifies timeouts by type (publish retries on `PublishTimeout`, docs on
  // `DocsGitTimeoutError`) supplies its own error; the default is the plain message below.
  makeError: (what: string | undefined, ms: number) => Error = (w, limit) =>
    new Error(`git ${w ?? 'call'} timed out after ${limit}ms`),
): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(makeError(what, ms)), ms)
    // Do not let this timer hold the process, or a jest worker, back from exiting.
    timer.unref()
  })
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer))
}

// The subprocess seam of `runBoundedGit`. Production uses `promisify(execFile)`; a test injects a
// stand-in to drive "the child never closes its pipes" without a real grandchild fixture.
export type GitExec = (
  file: string,
  args: string[],
  options: {
    cwd?: string
    timeout: number
    killSignal: string
    env: NodeJS.ProcessEnv
    maxBuffer?: number
    encoding?: 'latin1'
  },
  // `promisify(execFile)` attaches the child to its promise; an aborted call kills it through that,
  // and `input` is written to its stdin.
) => Promise<{ stdout: string; stderr: string }> & {
  child?: { kill(signal: NodeJS.Signals): boolean; stdin?: Writable | null }
}

export interface BoundedGitOptions {
  cwd?: string
  // The COMPLETE environment of the child, built by the caller with `gitChildEnv` (or the stricter
  // station-2 `scrubbedEnv`). Required on purpose: there is no default that could be the ambient
  // `process.env`, and `execFile` without an `env` option would inherit exactly that.
  env: NodeJS.ProcessEnv
  timeoutMs: number
  // Names the call in the timeout message.
  what?: string
  maxBuffer?: number
  exec?: GitExec
  timeoutError?: (what: string | undefined, ms: number) => Error
  // Ends the call early: the child gets the same SIGKILL as on its timeout (`execFile`'s own
  // `signal` would send SIGTERM, which a hung git ignores), and the promise rejects at once even if
  // a grandchild keeps the pipes open. A caller whose own run was
  // cancelled must not leave a git behind (the advisors' cancel, design 2026-10-27 §2 L2).
  signal?: AbortSignal
  // Written to the child's stdin, which is then closed (`cat-file --batch`). Without it stdin stays
  // as `execFile` leaves it.
  input?: string
  // `latin1` makes stdout one character per byte, for a caller that slices it by byte counts.
  encoding?: 'latin1'
}

// The one bounded git invocation of the backend: `execFile`'s own timeout (child only) with SIGKILL,
// plus the outer `withDeadline` that holds when a grandchild keeps the stdio pipes open.
export function runBoundedGit(
  args: string[],
  opts: BoundedGitOptions,
): Promise<{ stdout: string; stderr: string }> {
  const exec = opts.exec ?? (execGit as unknown as GitExec)
  const { signal } = opts
  if (signal?.aborted) return Promise.reject(abortedError(opts.what))
  const pending = exec('git', args, {
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    env: opts.env,
    timeout: opts.timeoutMs,
    // A hung git does not honour any signal politer than this one.
    killSignal: 'SIGKILL',
    ...(opts.maxBuffer !== undefined ? { maxBuffer: opts.maxBuffer } : {}),
    ...(opts.encoding !== undefined ? { encoding: opts.encoding } : {}),
  })
  const stdin = pending.child?.stdin
  if (opts.input !== undefined && stdin) {
    // A git that dies early closes the pipe: EPIPE is its exit's to report, not a crash.
    stdin.on('error', () => undefined)
    stdin.end(opts.input)
  }
  const work = withDeadline(pending, opts.timeoutMs + KILL_GRACE_MS, opts.what, opts.timeoutError)
  if (signal === undefined) return work
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      pending.child?.kill('SIGKILL')
      reject(abortedError(opts.what))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

function abortedError(what: string | undefined): Error {
  const err = new Error(`git ${what ?? 'call'} was aborted`)
  err.name = 'AbortError'
  return err
}

// ---------------------------------------------------------------------------------------------
// The environment of a git child
// ---------------------------------------------------------------------------------------------

// Which of the BACKEND's own environment variables a git child may see. An allowlist, because this
// runner used to spread the whole `process.env` into every child, and that was the blocker of this
// file's review.
//
// The hole it closes, and it is a credential hole rather than a tidiness one. Two of the calls of
// this package run with their cwd INSIDE the clone the documentation agent may write to at will
// (`git-workspace.ts` `material()` and `refresh()`). git reads configuration out of that
// repository's own `.git/config`, and several config keys NAME A PROGRAM git then executes:
// `core.pager`, `core.fsmonitor`, `diff.external`, a `textconv`, a `filter` driver's clean/smudge
// commands and `credential.helper` among them. So one line written into that file bought the agent
// a program running with the backend's FULL environment, which carries `KB_WIKI_WRITE_TOKEN` and
// `KB_WRITE_GRANT_SECRET`: the write token is the one credential the whole package exists to keep
// out of the workspace (plan 5.1 point 1, itself `UC-KNOW-9`'s second scenario applied to the
// workspace, `know-knowledge-and-context-architecture.md:239-243`), and the grant secret signs
// every grant, so leaking it is forging authorizations to a gate everything else rests on
// (`:785-787`). A wiki IS a git repository (`:233`), which is why an agent-writable directory and a
// git configuration file are the same directory here.
//
// WHAT THIS DOES NOT CLOSE, and it is worth being exact about, because an earlier version of this
// paragraph was exact about the wrong thing. It used to claim that what the allowlist removes is
// the CREDENTIAL from that program's reach. **That sentence was false, and it was measured false**
// (real git 2.45.1, the probe behind `NO_REPO_PROGRAM_ARGS` below): a `.git/hooks/`
// reference-transaction hook in the workspace runs during the credentialed fetch and is handed
// `GIT_CONFIG_VALUE_0=Authorization: Basic <token>`, because the credential of THIS call arrives
// through `add` and a child inherits it like any other variable. The allowlist removes the
// BACKEND's own environment (`KB_WIKI_WRITE_TOKEN`, `KB_WRITE_GRANT_SECRET`) and nothing more.
//
// So what actually keeps the read token out of a program the workspace names is NOT this list: it
// is `NO_REPO_PROGRAM_ARGS`, plus the refusal of any draft piece that names `.git` at all
// (`docs/agent/workspace-files.ts`). What remains open is the rest of it: an agent that gets a line
// into `.git/config` by some other route can still make git run a program as the backend user, and
// that is code execution it largely already has by being able to write in that directory at all.
//
// Every family on the list is here because git in THIS deployment cannot do its work without it. A
// list that is too narrow is the OTHER way to get this wrong, and it fails in the worst possible
// place: every clone breaks in production while the specs stay green, because they clone over
// `file://` and never touch a proxy or a certificate.
//
//   * `PATH` is how git finds its own subcommands and helpers; without it a child may not even
//     start. `SystemRoot` and `SystemDrive` are the Windows equivalents of that (the developer
//     machines, where a child with no `SystemRoot` loses socket and DLL loading).
//   * `HOME`, and `USERPROFILE` as its Windows spelling: git resolves `~/.ssh`, its helper state and
//     several of its own temporary paths relative to it, and a child without either has no home at
//     all. The per-user CONFIG git would also resolve from them is the one thing they must not buy,
//     which is what `GIT_CONFIG_GLOBAL` below takes back out; they stay on the list because they are
//     more than that one file. Kept until a clone is proved to survive without them, since the way
//     an over-narrow list fails is in production while every `file://` spec stays green.
//   * `TEMP`, `TMP`, `TMPDIR`: git writes packs, patches and index locks through the temp
//     directory, and `apply` of a whole draft is exactly such a call.
//   * `LANG` and `LC_ALL` decide the encoding of what git says, which is what the redactor and the
//     failure text downstream then carry.
//   * `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` and their lowercase spellings, because the
//     Kubernetes VLAN has NO direct route out: the charts set these and `core/net/outbound-proxy.ts`
//     reads exactly these six, so a git child without them cannot reach the wiki host at all, and
//     the failure reads as a wrong credential. Both spellings, since git and curl honour either.
//   * `GIT_SSL_CAINFO`, `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`: the internal hosts serve a chain
//     that needs the extra root (`core/tls/extra-ca.ts` does the Node-side half of this), and a
//     verification failure on a push is not a failure anyone should have to debug twice.
//
// It deliberately carries no `EXTRA_CA_CERT_FILE`: that variable is this application's own and git
// does not read it, so forwarding it would look like trust it does not grant.
// scan family 9 ("an unscrubbed ambient environment is handed to a spawned child"). This list was
// git-only until that sweep; the families below it are true of ANY child this backend spawns, not
// just a git one — PATH/HOME/temp/locale/proxy/CA-cert are what a subprocess needs to find its own
// binaries, its home directory, a place to write temp files, a decided locale, and a route out
// through the Kubernetes VLAN's proxy with the internal CA it needs to trust. `GIT_SSL_CAINFO` is
// the one git-specific entry (git's own dedicated CA-bundle variable, meaningless to a non-git
// child), so `CHILD_ENV_ALLOWLIST_BASE` below carries everything else and `GIT_CHILD_ENV_ALLOWLIST`
// adds only that one.
export const CHILD_ENV_ALLOWLIST_BASE: readonly string[] = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'SystemRoot',
  'SystemDrive',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
  'NODE_EXTRA_CA_CERTS',
]

export const GIT_CHILD_ENV_ALLOWLIST: readonly string[] = [
  ...CHILD_ENV_ALLOWLIST_BASE,
  'GIT_SSL_CAINFO',
]

// The mechanism `gitChildEnv` and `harnessChildEnv` both build on: copy only the PRESENT keys named
// by `keys` out of `inherited`, then layer `add` over them. Never `{ ...process.env, ...add }` —
// that is exactly the finding this family closes, and the reason this function exists at all is so
// there is exactly one place that copies an environment key-by-key rather than N call sites each
// getting to decide it by hand.
//
// Only keys that are actually PRESENT are copied — see `gitChildEnv`'s own comment for why an absent
// variable must stay absent rather than arrive as an empty string.
function allowlistedChildEnv(
  keys: readonly string[],
  add: NodeJS.ProcessEnv,
  inherited: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of keys) {
    const value = inherited[key]
    if (value !== undefined) {
      env[key] = value
    }
  }
  return { ...env, ...add }
}

// Where `GIT_CONFIG_GLOBAL` points a git child, and the whole point of it is that nothing is there.
//
// The allowlist above forwards `HOME` and `USERPROFILE`, because git needs them for `~/.ssh` and its
// helper state, and it resolves the PER-USER configuration (`~/.gitconfig`, and
// `$XDG_CONFIG_HOME/git/config`) out of exactly those. That file names programs the same way the
// repository config in the agent's workspace does: a global `core.hooksPath`, a `credential.helper`,
// a `core.pager`, a `diff.external`. So the two costs `gitChildEnv` closes below (a hook that sees
// the write token, a credential helper running inside the workspace) were open from a second
// direction, through the host account's own file, which on a developer machine is whatever the last
// tool to touch it wrote and in a container image is whatever the base layer shipped. A planted
// `http.<wiki>.extraheader` there even rides along on the request this process authenticates.
//
// A path that does NOT exist, rather than `/dev/null`, which git also accepts but only names an
// empty file on one of the two platforms this runs on. git skips a config file it cannot open, on
// every platform, and this deployment needs nothing from a per-user config: what git needs arrives
// either through the allowlist (the proxy and CA families) or through the per-call
// `GIT_CONFIG_COUNT` trio that carries the credential, and both outrank a config file anyway.
//
// The name is absolute (a relative one would resolve against the cwd, which for two of this
// package's calls IS the directory the agent may write to) and carries a per-process random suffix,
// because a fixed path is one anybody who can write in the temp directory could create in advance
// and hand the hole straight back. Nothing ever creates it.
//
// WHAT THIS DOES NOT CLOSE: git honours `GIT_CONFIG_GLOBAL` from 2.32 (2021-06) on, and an older git
// ignores it and reads `~/.gitconfig` as before, so this hardens rather than enforces; the real-git
// cases in the spec are what prove the installed git obeys. That floor is one this repository
// already stands on: `harness/runner/io.spec.ts:556-560` sets the same variable for the harness's
// own git calls, and a `git init -b` anywhere in these specs needs 2.28 regardless. It also says
// nothing about the REPOSITORY config inside the workspace, which is what the allowlist rather than
// a flag is for.
const ABSENT_GLOBAL_GITCONFIG = join(tmpdir(), `kb-git-no-global-config-${randomUUID()}`)

// The whole environment one git child gets: the allowlist copied out of `inherited`, plus what THIS
// call built (the `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n` credential of
// `gitCallEnv`, which is built here rather than inherited and therefore has to be passed
// explicitly), plus three hardening flags.
//
// Exported and used by the production path rather than reimplemented for a test: what a spec has to
// be able to assert is what the shipping runner really hands the child, and a second copy of this
// list would be a second answer to "what may a git child see". `inherited` defaults to `process.env`
// and is a parameter for the same reason `proxyPlan(env)` takes one (`core/net/outbound-proxy.ts`):
// the decision is then testable without a global.
//
// Only keys that are actually PRESENT are copied. An absent variable must stay absent rather than
// arrive as an empty string: an empty `HOME` is not "no home" to git but a home at the root of
// nothing, and an empty `PATH` changes where git looks for its own helpers, so an over-eager copy
// would trade a leak for a behaviour change.
//
// The three flags are cheap and each closes a program-execution path rather than expressing a
// preference, which is why they are set AFTER `add` and cannot be turned back on by a call site:
//
//   * `GIT_CONFIG_NOSYSTEM=1` stops the machine-wide gitconfig (`/etc/gitconfig`, and on Windows the
//     `ProgramData` one) from contributing a `core.pager` or a `credential.helper` of its own. The
//     agent cannot write that file, but the runner image and the developer machines are not the same
//     machine, and a config that varies per host is a variable this gate should not have.
//   * `GIT_CONFIG_GLOBAL` does the same for the PER-USER file, which the forwarded `HOME` and
//     `USERPROFILE` would otherwise lead git straight to; see `ABSENT_GLOBAL_GITCONFIG` above for
//     the hole that leaves open without it and for what it still does not close. Without this one,
//     `GIT_CONFIG_NOSYSTEM` reads as more protection than it grants: it names one of git's three
//     configuration levels, and the other host-owned one stayed on.
//   * `GIT_TERMINAL_PROMPT=0` turns "git cannot authenticate" into an ERROR rather than a read on a
//     terminal this process does not have, which would hang a request instead of failing it. It is
//     set here as well as in `gitCallEnv`, so it holds for a call that passes no environment at all.
export function gitChildEnv(
  add: NodeJS.ProcessEnv = {},
  inherited: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return {
    ...allowlistedChildEnv(GIT_CHILD_ENV_ALLOWLIST, add, inherited),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: ABSENT_GLOBAL_GITCONFIG,
    GIT_TERMINAL_PROMPT: '0',
  }
}

// The non-git counterpart (scan family 9's sweep): the same allowlist mechanism, minus git's own
// hardening flags (which name git-specific config levels — `GIT_CONFIG_NOSYSTEM` /
// `GIT_CONFIG_GLOBAL` mean nothing to a program that is not git) and minus `GIT_SSL_CAINFO` (git's
// own CA-bundle variable). For a harness-spawned CLI (a reviewer, a workspace agent) that still
// needs to find its binaries, its home directory, a temp dir, a locale and a route through the
// cluster's proxy with the internal CA it trusts — exactly what `CHILD_ENV_ALLOWLIST_BASE` documents
// — without the rest of this backend's own process.env (database URLs, this backend's own GitLab
// and model-provider credentials) riding along.
//
// Deliberately the SAME builder as `gitChildEnv`, not a second one: two allowlist functions is two
// answers to "what may a spawned child see", and the day one of them gains a key the other should
// also have gained is exactly how that answer drifts apart unnoticed.
export function harnessChildEnv(
  add: NodeJS.ProcessEnv = {},
  inherited: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return allowlistedChildEnv(CHILD_ENV_ALLOWLIST_BASE, add, inherited)
}

// ---------------------------------------------------------------------------------------------
// The programs the repository itself names
// ---------------------------------------------------------------------------------------------

// Where a git child is told its hooks live, and the whole point of it is that nothing is there.
// Same shape and the same three reasons as `ABSENT_GLOBAL_GITCONFIG` above: ABSOLUTE, because a
// relative name resolves against the cwd, which for the calls that matter here IS the directory the
// agent may write in; per-process RANDOM, because a fixed path is one anybody who can write in the
// temp directory could create in advance and hand the hole straight back; and NEVER CREATED.
const ABSENT_HOOKS_DIR = join(tmpdir(), `kb-git-no-hooks-${randomUUID()}`)

// The flags that stop a file INSIDE the repository from becoming a program git runs. Arguments
// rather than environment, because `-c` outranks every configuration file including the
// repository's own, and the repository's own is the one file the agent can reach.
//
// MEASURED with real git 2.45.1 rather than argued, because the paragraph this replaces argued and
// was wrong. A `.git/hooks/reference-transaction` planted in a clone RUNS during `git fetch` as
// soon as the fetch moves a ref, and the environment it is handed carries this call's
// `GIT_CONFIG_VALUE_0`, which is the `Authorization: Basic <token>` header. With
// `-c core.hooksPath=<absolute nonexistent>` in front of the same fetch the hook does not run, the
// fetch still succeeds, and a `core.hooksPath` the repository config itself sets is OVERRIDDEN
// rather than merged.
//
//   * `core.hooksPath` closes both roads into a hook: the `.git/hooks` directory itself, and a
//     `core.hooksPath` line pointing somewhere else in the tree.
//   * `core.fsmonitor` is the second one and the worse of the two, because it needs no ref to move:
//     MEASURED, a `core.fsmonitor = <script>` in the repository config runs on `git status`, on the
//     `add --intent-to-add` this package makes before every diff, AND on the credentialed fetch,
//     with the same credential in its environment. `false` rather than an empty value, because
//     false is the spelling git documents for "no monitor at all".
//
// Deliberately NOT on the list, so the next reader does not have to rediscover why: `core.pager`
// cannot fire, because these children are handed pipes rather than a terminal; `diff.external` and
// the textconv drivers are already off on the one call that would run them (`git-workspace.ts`'s
// `DIFF_ARGS` passes `--no-ext-diff` and `--no-textconv`); and everything else that names a program
// (`core.sshCommand`, `protocol.<x>.command`, `uploadpack.packObjectsHook`,
// `core.alternateRefsCommand`, a `filter` driver's clean and smudge) needs a line in `.git/config`,
// which is a file no draft piece may name any more (`docs/agent/workspace-files.ts`'s
// `namesGitDir`). This list is the belt under those braces and not a replacement for them: the
// two flags are what holds if a `.git` write is reached by a route nobody thought of.
export const NO_REPO_PROGRAM_ARGS: readonly string[] = [
  '-c',
  `core.hooksPath=${ABSENT_HOOKS_DIR}`,
  '-c',
  'core.fsmonitor=false',
]

// The flags in FRONT of a call's own arguments, which is the only place git reads them: `-c` is a
// global option and git refuses it after the subcommand. `subcommandOf` above steps over `-c` and
// its value, so the timeout budget is still read off the real subcommand rather than off a flag.
//
// It is applied by the CALLER that builds the argument list (`git-workspace.ts`'s `runGit`) rather
// than inside `runGitProcess`, and that placement is the point: `GitRun` is an injectable seam, so
// a runner a test or a later caller substitutes would otherwise silently drop the hardening, and
// what a spec has to be able to assert is what the shipping call really passes git.
export function noRepoPrograms(args: string[]): string[] {
  return [...NO_REPO_PROGRAM_ARGS, ...args]
}

export const runGitProcess: GitRun = async (args, opts) => {
  const { stdout } = await runBoundedGit(args, {
    cwd: opts.cwd,
    // Never `{ ...process.env, ... }`: see `gitChildEnv` for the credential this file used to
    // hand to any program a writable `.git/config` names.
    env: gitChildEnv(opts.env),
    timeoutMs: budgetMsFor(args),
    what: subcommandOf(args),
    maxBuffer: MAX_OUTPUT_BYTES,
  })
  return stdout
}

// ---------------------------------------------------------------------------------------------
// The credential
// ---------------------------------------------------------------------------------------------

// What a call needs to know about the credential, and deliberately no more: a base URL to scope the
// header to and a token that may be absent. Both callers' config objects satisfy it structurally,
// which is what keeps this file from importing either of them and from having an opinion on WHICH
// secret it is carrying.
export interface GitCredentialScope {
  // The wiki platform's base URL, e.g. `https://gitlab.example.com`, with no trailing slash:
  // the same string scopes the header's config key, so a stray slash would silently un-scope it.
  baseUrl: string
  // Optional because a wiki that needs no credential is a legitimate deployment on the read side.
  token?: string
}

// git-over-HTTP with a token: the username is conventional and the token is the password. Base64 is
// not a protection, it is the encoding the Basic scheme requires, and it has one property that is:
// its output carries no CR or LF, so a token with a newline in it cannot inject a second header
// line into the request.
export function basicCredential(token: string): string {
  return Buffer.from(`oauth2:${token}`, 'utf8').toString('base64')
}

// The environment of ONE git call.
//
// The credential goes in as a scoped `http.<url>.extraheader` through `GIT_CONFIG_COUNT` and
// friends, and both halves of that sentence are the security property:
//
//   * NOT in the clone URL. git writes the URL it was given into `remote.origin.url`, so the
//     `https://user:token@host/...` form leaves the token on disk in `.git/config`, inside the very
//     directory the agent works in, and it shows up in any `git remote -v`.
//   * NOT in argv. The command line of a running process is readable machine wide (`ps`,
//     `/proc/<pid>/cmdline`, the Windows process listing), so a token in `-c http.extraheader=...`
//     is as good as published. An environment variable is exclusive to this one child process, is
//     never written to a file, and disappears with the process even if it is killed.
//
// Scoped to the base URL rather than set for all of `http.`, so a redirect to another host does not
// carry the Authorization header with it. And it is given only to the calls that actually go over
// the network: a `config` or a `rev-parse` has no use for it, and the window in which the plaintext
// exists at all stays as small as the work needs, which is the reasoning `docs-repo.ts:417-419`
// gives.
export function gitCallEnv(scope: GitCredentialScope, credential: boolean): NodeJS.ProcessEnv {
  // Given to every call, including the ones with no credential: it is not a rope for the credential
  // but what turns "git cannot authenticate" into an ERROR rather than a read on a terminal this
  // process does not have, which would hang the request instead of failing it.
  const env: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: '0' }
  // An absent token is the read side's legitimate deployment; a BLANK one has to become absent
  // rather than travel as an empty header, because an `Authorization: Basic` with nothing behind it
  // comes back as a permission failure, which sends whoever reads the log after the wrong thing
  // entirely. The writer's own copy of this check only tested `credential`, because its config
  // parser rejects an empty token; the stricter of the two is kept, so the guard holds even if a
  // caller is constructed around a config that was never parsed.
  if (!credential || scope.token === undefined || scope.token === '') {
    return env
  }
  env.GIT_CONFIG_COUNT = '1'
  env.GIT_CONFIG_KEY_0 = `http.${scope.baseUrl}/.extraheader`
  env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${basicCredential(scope.token)}`
  return env
}

// ---------------------------------------------------------------------------------------------
// What leaves this layer as text
// ---------------------------------------------------------------------------------------------

// git's error text goes into the log, and the log gets pasted into a job run. The redaction sits in
// the layer closest to the process rather than at each call site that would have to remember it,
// which is the rule `harness/config-model/config-write.port.ts` and `gitlab-publish.adapter.ts`
// already follow.
//
// A LIST of secrets, which is the stricter of the two copies this replaces: the workspace scrubbed
// its read token, and the writer scrubbed its push token AND the grant secret, with the reasoning
// that git never sees the grant secret but a message assembled from several sources is exactly where
// an assumption like that stops holding. Both forms of each secret are scrubbed, because what the
// process was HANDED is the encoded one.
export function redactSecrets(message: string, secrets: readonly (string | undefined)[]): string {
  let text = message
  for (const secret of secrets) {
    // An empty secret would be catastrophic rather than merely useless: `split('')` splits into
    // characters, so the message would come back as a wall of asterisks instead of the reason git
    // failed, and a deployment whose token failed to resolve is exactly when somebody needs to read
    // that reason.
    if (secret === undefined || secret === '') {
      continue
    }
    text = text.split(basicCredential(secret)).join('***').split(secret).join('***')
  }
  return text
}

// What a failed child process said. `execFile` puts the command line in `message` and git's own
// words in `stderr`, and both are needed: the first says which call it was, the second says why it
// failed.
export function failureText(err: unknown): string {
  if (typeof err === 'object' && err !== null) {
    const failure = err as { message?: string; stderr?: string }
    const stderr = typeof failure.stderr === 'string' ? failure.stderr.trim() : ''
    return [failure.message ?? '', stderr].filter((part) => part !== '').join(' | ')
  }
  return String(err)
}

// The one text a failed git call becomes, redacted. `what` is what the CALLER was doing, in its own
// words: a caller has to be able to tell "the wiki could not be fetched" from "the draft could not
// be read", and git's message alone does not say which of its own calls this was in the sequence.
//
// Both callers wrap the result in their own named error class rather than sharing one, and that is
// deliberate: `WorkspaceGitError` and `WikiWriteGitError` are different diagnoses for a caller to
// catch, while the TEXT is one thing with one redactor behind it.
export function gitFailureText(
  what: string,
  err: unknown,
  secrets: readonly (string | undefined)[],
): string {
  const reason = failureText(err)
  // Never an empty tail: "git clone of wiki x failed:" with nothing after it reads as a truncated
  // log line, and somebody goes looking for the rest of it.
  return redactSecrets(
    `git ${what} failed: ${reason === '' ? 'git gave no reason' : reason}`,
    secrets,
  )
}

// ---------------------------------------------------------------------------------------------
// Names that become paths
// ---------------------------------------------------------------------------------------------

// One path segment, and nothing that a path or git's option parser reads as something else. What it
// refuses is the point: `..` and any separator (a write outside the configured root), a leading dash
// (git would read the name as an option rather than as a directory), a colon (a drive-relative path
// on Windows), a leading dot (`.git` is not a page) and the empty string.
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/

// A GitLab project path legitimately carries slashes (`group/project`), so a wiki name is checked
// segment by segment rather than as one segment. The cap is on the NUMBER of segments, because the
// name lands in a URL and a name of a thousand segments is not a project path.
export const MAX_WIKI_SEGMENTS = 8

export function isSafeSegment(value: string): boolean {
  return SAFE_SEGMENT.test(value)
}

export function isSafeWikiName(wiki: string): boolean {
  const segments = wiki.split('/')
  return segments.length <= MAX_WIKI_SEGMENTS && segments.every((part) => isSafeSegment(part))
}
