import { execFile } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { access, readFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { DEFAULT_GIT_USERNAME, GIT_USERNAME_RE, type DocsSourceConfig } from './docs.types'
import { gitChildEnv, withDeadline as gitWithDeadline } from '../kb/write/git-run'
import { httpOrigin } from '../secrets/secret-store'

// What `buildAuthInvocation` accepts as the origin of its credential scope.
const ORIGIN_RE = /^https?:\/\/[A-Za-z0-9.-]+(?::\d+)?$/

// Careful not to call this one `run` as well: the constructor below has a parameter property of the
// same name, parameter defaults are evaluated in the parameter scope, and `run = run` would hit the
// TDZ (a ReferenceError at runtime) — not the kind of bug you can find by spotting a typo.
const execGit = promisify(execFile)

// Two **mutually independent** properties of a single git call. They used to be one and the same
// boolean: `withCredential` picked the credential and the timeout budget at once. A future network
// call without a credential (`ls-remote` on a public repo, a fetch from an anonymous mirror, ...)
// would then quietly get the 15-second local budget while what it has to do is go over the network
// — that is not an error, it is a timeout disguised as a failure. Once split, the budget looks only
// at `network` and the credential only at `credential`.
export interface GitCall {
  network: boolean // this call goes over the network → use networkMs
  credential: boolean // this call has to authenticate → attach the credential helper
}

// clone / fetch: goes over the network and authenticates.
const NETWORK_AUTHED: GitCall = { network: true, credential: true }
// rev-parse / reset / remote set-url: neither.
const LOCAL: GitCall = { network: false, credential: false }

// Every single git call has to be bounded. GIT_TERMINAL_PROMPT=0 only turns a "prompt" into a
// failure, it does nothing about a **network** hang: when TCP to bitbucket.example.com is blackholed, git
// waits forever. pull() is the entry point of the periodic refresh, and one unreachable source would
// stall the refresh indefinitely — that is not an error, that is a standstill, and much harder to
// notice than an error.
//
// The budgets differ for network calls (clone/fetch) and local ones (rev-parse/reset): if a local
// git has not come back after 15 seconds, the problem is not the network speed. The values are kept
// in line with their counterparts in harness/attempt/gitlab-publish.adapter.ts.
export interface DocsGitTimeouts {
  networkMs: number // clone / fetch
  localMs: number // rev-parse / reset
  // execFile's timeout only reaches the **child** process. `git clone` starts git-remote-https as a
  // grandchild, and a grandchild that inherited the pipes can keep the promise alive longer than
  // that timeout (the lesson of Task 12 over in harness). So there is one more master cut-off
  // outside of it, with just this much more grace than the child-process-level budget — under normal
  // circumstances it is always the child process that gets SIGKILLed first.
  killGraceMs: number
}

export const DEFAULT_DOCS_GIT_TIMEOUTS: DocsGitTimeouts = {
  networkMs: 60_000,
  localMs: 15_000,
  killGraceMs: 5_000,
}

// The budget looks only at `network`. Exporting it separately and making it separately testable **is
// the entire content of this fix**: today every network call happens to carry a credential too, so
// "the budget keys off network" and "the budget keys off credential" **give exactly the same answer
// for the three call shapes that exist** — there is not one black-box test that can tell them apart.
// The only thing that can tell them apart is a fourth shape: over the network, but unauthenticated
// (`ls-remote` on a public repo, a fetch from an anonymous mirror, ...). It has no call site yet, but
// once the budget logic is pulled out into this pure function, that shape **can be asserted right
// now**, so the mutation "change network back to credential" goes red immediately, instead of having
// to wait for someone to actually add that call site and eat a bogus 15-second timeout in production.
export function gitBudgetMs(call: GitCall, timeouts: DocsGitTimeouts): number {
  return call.network ? timeouts.networkMs : timeouts.localMs
}

// The timeout is reported separately from a "failure": this message holds no credential (only the
// source id and the budget), and for a periodic refresh, "it is stuck" and "it cannot be fetched"
// are completely different diagnoses. That is why the catch in ensure()/pull() does not squash it
// into that generic message.
export class DocsGitTimeoutError extends Error {
  constructor(sourceId: string, ms: number) {
    super(`git timed out after ${ms}ms for docs source "${sourceId}"`)
    this.name = 'DocsGitTimeoutError'
  }
}

// "A credential reference is configured, but that reference does not resolve." Just like the
// timeout, the catch in ensure()/pull() must not squash it into that generic "cannot be fetched":
// git was never even started, the problem is in the configuration, and the operators need to know
// **which environment variable** it is.
//
// The reason it is a class and not just a string is that credential resolution was deferred to the
// **first git call that really has to go over the network** (see CredentialResolver below) — so the
// place it shows up is right inside that catch, and only letting it through by class gets it to the
// outside. DocsGitTimeoutError uses the same channel.
export class DocsCredentialError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DocsCredentialError'
  }
}

function withDeadline<T>(work: Promise<T>, ms: number, sourceId: string): Promise<T> {
  return gitWithDeadline(work, ms, sourceId, () => new DocsGitTimeoutError(sourceId, ms))
}

// realpath away "the part of the path that already exists" and stitch the non-existent tail back on
// literally.
//
// Why realpathSync(target) cannot be called directly: it throws ENOENT when the target does not
// exist, and "the file does not exist" must never be reported as "out of bounds" — those are two
// completely different things, and mixing them up makes an ordinary 404 look like an attack.
function canonicalize(target: string): string {
  const tail: string[] = []
  let head = target
  for (;;) {
    try {
      return join(realpathSync(head), ...tail)
    } catch (e) {
      // Anything other than ENOENT (ELOOP, EACCES, ...) is rethrown as is: that is a real filesystem
      // error, it has a name and no ambiguity, and it is safer than quietly falling back to the
      // literal path — falling back would mean giving up this check exactly when "it cannot be
      // resolved".
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw e
      }
      const parent = dirname(head)
      if (parent === head) {
        return target // nothing exists, all the way up to the filesystem root
      }
      tail.unshift(basename(head))
      head = parent
    }
  }
}

function escapes(candidate: string, root: string): boolean {
  const rel = relative(root, candidate)
  return rel === '..' || rel.startsWith(`..${sep}`)
}

// Whether this (already canonicalized) path lands inside the working copy's own git directory.
//
// What is judged is the **real path**, not the literal string the caller passed in. A literal check
// is not enough here, and not just in theory — measured: a `docs/gitlink -> <root>/.git` symlink in
// the source repo let `docs/gitlink/config`, a path that literally does not have a single `.git`
// segment in it, read .git/config. So this check has to reuse that result from after realpath.
//
// What leaks has to be stated precisely: the credential is **not** in there — the token does not go
// into argv (`-c credential.helper=` + env), and it does not go into .git/config either (`remote
// set-url origin` immediately after the clone). What leaks is the commit history, author e-mail
// addresses, internal remote hostnames, and any key that was ever committed, deleted later, but
// whose object is still reachable. `/api/mcp` is unauthenticated (human ruling: no authentication is
// added on this branch), which is exactly why this one is worth closing now.
//
// Compared case-insensitively: that is how git itself recognizes `.git` on a number of filesystems,
// and a docs directory that is really named `.GIT` does not exist. `.gitignore`, `.github` and the
// like are **not** affected — what is compared is the whole path segment, not a prefix.
function reachesGitDir(realTarget: string, realRoot: string): boolean {
  const rel = relative(realRoot, realTarget)
  if (rel === '') {
    return false // the root itself
  }
  return rel.split(sep).some((segment) => segment.toLowerCase() === '.git')
}

// Resolve a repo-relative path into an absolute one and guarantee that it **has not walked out of
// that source's repo root**.
//
// This is the filesystem equivalent of mcpdoc's domain allowlist (design §11): the path of
// `docs.read({source, path})` comes from the model, and model output is untrusted input. `..`,
// absolute paths, and spellings that "jump out of the root after normalization" are rejected across
// the board. Note that `startsWith(root)` is not enough — `/srv/docs/pk-evil` also starts with
// `/srv/docs/pk`; use relative().
// Three checks:
//   1) The literal check — blocks `..`, absolute paths, and spellings that jump out of the root after
//      normalization. It does not touch the filesystem and is the cheapest.
//   2) The real check — resolve the symlinks and check once more. This one is the hole the previous
//      one cannot see: readFile follows symlinks, and git clone on Linux materializes links in the
//      repo as real links by default. A link in the source repo pointing at /etc/passwd (or at this
//      backend's own .env) is literally entirely inside the root.
//   3) The git directory check — see reachesGitDir. It reuses **the same** realpath result as check
//      2, because a path that literally does not have a single `.git` segment in it can read into
//      .git via a symlink in the source repo (measured).
// The root needs a realpath as well: if only the target is resolved and not the root, a source root
// that is itself reached through a symlink would make a **legitimate** read be misjudged as out of
// bounds.
//
// The `isAbsolute(relPath)` clause looks as if escapes() covered it (for any root that is not `/`, an
// absolute path necessarily jumps out of the root after normalization), but it is not dead code: when
// the root is **exactly `/`**, escapes() cannot see an absolute path — relative('/', '/etc/passwd')
// === 'etc/passwd', which does not start with `..`. resolveInside is exported, and the way this
// clause fails is by "silently letting things through", so it stays, pinned directly by a test with
// root='/' (the rule from kb-ingestor.ts:367: a clause that a mutation can delete for free must not
// ship — the approach here is to make deleting it go red, rather than to delete it).
export function resolveInside(root: string, relPath: string): string {
  const realRoot = canonicalize(resolve(root))
  const target = resolve(realRoot, relPath)
  if (isAbsolute(relPath) || escapes(target, realRoot)) {
    throw new Error(`path "${relPath}" resolves outside source root`)
  }
  const realTarget = canonicalize(target)
  if (escapes(realTarget, realRoot)) {
    throw new Error(`path "${relPath}" resolves outside source root through a symlink`)
  }
  if (reachesGitDir(realTarget, realRoot)) {
    throw new Error(`path "${relPath}" reaches into the git directory of the source repo`)
  }
  return target
}

// The credential is passed via the credential helper: **the value only travels through env, only the
// variable name appears in argv**.
//
// argv is readable machine-wide (`ps`, `/proc/<pid>/cmdline`), so once a credential is in argv it is
// as good as public — base64 does not count as protection either, that is just an encoding. env is
// exclusive to this one execFile call: it does not touch this process's process.env (so it cannot
// leak to any other child process the backend starts later), and it is not written to any file (the
// value disappears together with the child process as soon as it exits, even if it is killed by
// SIGKILL — unlike a config file, there is no residue left on disk to clean up).
//
// Never use `https://user:token@host/...`: that form gets written by clone into
// remote.origin.url in .git/config, so the token lies around on disk long-term and shows up in any
// `git remote -v`.
//
// Pulled out into a pure function and exported separately, in the same shape as buildPushInvocation
// in harness/attempt/gitlab-publish.adapter.ts: two mutually inconsistent credential paths in one
// repository are a defect in themselves. A pure function also makes "does git really accept this
// helper string" verifiable directly, without a network (see `git credential fill` in the spec).
//
// The helper answers for ONE origin, the source remote's (review fix R6-O): `credential.<origin>.helper`
// rather than `credential.helper`. git asks a helper about every host it has to authenticate to, and
// an unscoped helper answered every one of them. Measured with git 2.45: an origin that redirects
// its first request to another host made git ask about that other host, and the unscoped helper
// handed it the token. Scoped, git asks the helper about the origin only; any other host gets no
// answer and, with the prompt disabled, the call fails. Required whenever there is a credential, so
// no caller can fall back to the unscoped form by leaving it out.
export function buildAuthInvocation(
  credential?: string,
  username: string = DEFAULT_GIT_USERNAME,
  origin?: string,
): {
  args: string[]
  env: NodeJS.ProcessEnv
} {
  if (!credential) {
    return { args: [], env: {} }
  }
  // The username likewise only travels through env, so there is no interpolation whatsoever in the
  // helper snippet — the injection surface drops straight to zero. This validation is therefore a
  // second line of defense (parseDocsSources already blocks it once), but what it guards against is
  // "someone bypasses the configuration in the future and calls this function directly".
  //
  // It throws DocsCredentialError instead of a bare Error: this function is called by runGit via
  // authInvocation, and that is exactly **inside** the try block of ensure()/pull() — a plain Error
  // would be squashed into `could not clone docs source "<id>"`, turning "the username in the
  // configuration is invalid" into "cannot be fetched", pointing at the network instead of at the
  // configuration. And the very reason this path exists (previous paragraph) is "someone bypasses
  // parseDocsSources and calls it directly", which is to say it is **reachable**.
  if (!GIT_USERNAME_RE.test(username)) {
    throw new DocsCredentialError(`git username must match ${String(GIT_USERNAME_RE)}`)
  }
  // It becomes part of a config KEY on the command line, so only an exact origin passes: an http(s)
  // scheme, a host, an optional port, nothing after it (no path, no `=` that would end the key).
  if (origin === undefined || !ORIGIN_RE.test(origin) || httpOrigin(origin) !== origin) {
    throw new DocsCredentialError(
      'a docs credential is presented only to an http(s) remote, scoped to its origin; this ' +
        'source has no such origin',
    )
  }
  return {
    args: [
      // The empty value in front is not redundant: git **merges** the credential.helper list in the
      // order system → global → repo → worktree → command line `-c`, and the command line is added
      // last, not first. Any helper already configured on the host (even just a leftover `store`)
      // gets asked first, and as soon as it can answer with username+password, git stops asking
      // further and our entry never gets its turn. The empty value clears the accumulated list.
      // The reset stays unscoped: it empties the helper list git has collected for this URL so far,
      // and ours is then the only entry, for the one origin.
      '-c',
      'credential.helper=',
      '-c',
      `credential.${origin}.helper=!f() { echo username="$DOCS_USERNAME"; echo password="$DOCS_TOKEN"; }; f`,
    ],
    env: { DOCS_USERNAME: username, DOCS_TOKEN: credential },
  }
}

// Fetch the credential plaintext once. Synchronous: behind it is SecretStore.resolve (one in-memory
// lookup), and making it asynchronous would make "when exactly is the plaintext obtained" hard to
// reason about. Returning undefined = this source needs no credential (a public repo, or an
// ssh/credential helper already present on the host); throwing DocsCredentialError = a reference is
// configured but cannot be fetched.
export type CredentialResolver = () => string | undefined

// The server-side working copy of one indexed source (Q3 ruling: server-side clone + periodic pull).
//
// The failure posture is copied from workspace-seed.ts: if it cannot be fetched, **fail loudly**.
// The difference is that that one never clones (the Pod has zero credentials) while this one may —
// DocsRepo runs inside the backend process, and the backend is the only place that holds code
// platform credentials (design §3.4). But never return an empty index pretending "the specification
// does not say" (design §6.1).
export class DocsRepo {
  private readonly dir: string
  // `#` is **runtime** private: unlike TS's `private` (which only exists at compile time), and
  // unlike an own property that has been made non-enumerable (`Object.getOwnPropertyNames` and
  // `inspect(o, {showHidden:true})` still see it), a private field is not a property at all, and no
  // reflection can get at it. And what is stored here is not even the plaintext, but **the function
  // that fetches the plaintext** (below).
  readonly #credential: CredentialResolver

  constructor(
    root: string,
    private readonly cfg: DocsSourceConfig,
    // The credential is resolved **on demand**, not at assembly time (design: the SecretStore seam).
    // Passing a function instead of a value has three consequences, and every one of them is a goal
    // of this round of fixes:
    //   1) Assembly time does not touch SecretStore. Nest's useFactory runs before **any**
    //      onModuleInit, and onModuleInit is the only place in this repository that puts credentials
    //      into SecretStore — resolving inside the factory means that configuring
    //      DOCS_CREDENTIAL_* keeps the whole backend from starting (not just the docs axis).
    //   2) The window in which the plaintext exists in memory narrows to "one git call" instead of
    //      the entire lifetime of the process.
    //   3) A resolution failure becomes a **degradable refresh failure** (DocsCredentialError passes
    //      through the catch of ensure/pull) rather than a startup crash.
    // Passing a string directly is still legal too (tests, and call sites where "the credential is
    // already in hand"); it gets wrapped in place into a constant function — so with either spelling
    // the plaintext never becomes a field of this object.
    credential?: string | CredentialResolver,
    // Injectable, purely so that the credential handling can be asserted in unit tests — both argv
    // and env have to be observable, because the property "the value is in env, only the variable
    // name is in argv" can only be asserted by watching both at once. The default is the real
    // execFile.
    private readonly run: (
      bin: string,
      argv: string[],
      opts?: { env?: NodeJS.ProcessEnv; timeout?: number; killSignal?: string },
    ) => Promise<{ stdout: string; stderr: string }> = execGit,
    private readonly timeouts: DocsGitTimeouts = DEFAULT_DOCS_GIT_TIMEOUTS,
  ) {
    this.dir = join(root, cfg.id)
    this.#credential = typeof credential === 'function' ? credential : () => credential
  }

  // Prepare the working copy for the first time. If it already exists, return as is (pull is
  // refresh's business, not ensure's).
  async ensure(): Promise<void> {
    if (await this.isRepo()) {
      return
    }
    // this.dir is not pre-created: `git clone <url> <dir>` creates the target directory itself,
    // together with any missing parent directories. Pre-creating it is actively harmful — the
    // directory gets created but the clone fails, so the next ensure() faces an empty directory, and
    // clone's error message when it refuses to write into a non-empty directory is much harder to
    // read than "the directory does not exist".
    try {
      await this.runGit(
        [
          'clone',
          // **Never materialize symlinks** in the working copy: git writes a link in the repo as a
          // plain file whose content is the link's target string. This one clause backs out of two
          // things at once: (1) the checkout of `--depth 1` would materialize any link in the source
          // repo pointing outside the root (/etc/passwd, this backend's own .env, or `.git` itself)
          // as a real link; (2) the TOCTOU between resolveInside's realpath re-check and the readFile
          // that follows it — a concurrent pull (`reset --hard`) could otherwise have swapped a plain
          // file for a link between those two steps, and now reset cannot materialize a link either.
          // Those three checks in resolveInside **stay as they are**: this clause only protects a
          // working copy cloned by this process, and a copy that already existed on disk before this
          // change does not have this config.
          //
          // The position is delicate, and it was measured: it has to be `clone`'s **own**
          // `-c/--config` (it gets written into the new repo's .git/config, so every later
          // `reset --hard` follows suit too). Written as `git -c ... clone` it only takes effect for
          // that one clone and is not persisted — the next pull would materialize the links.
          '--config',
          'core.symlinks=false',
          '--depth',
          '1',
          this.cfg.remote,
          this.dir,
        ],
        NETWORK_AUTHED,
      )
      // origin is a clean URL to begin with (the credential never goes into the URL). This line is
      // belt-and-suspenders, to keep someone in the future from switching back to the userinfo form
      // without noticing that .git/config would leave the token on disk.
      await this.runGit(['-C', this.dir, 'remote', 'set-url', 'origin', this.cfg.remote])
    } catch (e) {
      // git's error message may carry the URL, and the URL may carry the credential. Only the source
      // id is surfaced, never err.message. The timeout is the exception: that message is built by us,
      // holds only the source id and the budget, and what it says is a completely different thing.
      if (e instanceof DocsGitTimeoutError || e instanceof DocsCredentialError) {
        throw e
      }
      throw new Error(`could not clone docs source "${this.cfg.id}"`)
    }
  }

  async pull(): Promise<void> {
    try {
      await this.runGit(['-C', this.dir, 'fetch', '--depth', '1', 'origin'], NETWORK_AUTHED)
      await this.runGit(['-C', this.dir, 'reset', '--hard', 'FETCH_HEAD'])
    } catch (e) {
      if (e instanceof DocsGitTimeoutError || e instanceof DocsCredentialError) {
        throw e
      }
      throw new Error(`could not pull docs source "${this.cfg.id}"`)
    }
  }

  // The source's current commit sha (design §9). The CLAUDE.md of ai-first-development requires
  // referencing by pinned tag, but that repo's git tags are empty — so the sha is used (it always
  // exists), and a tag, if one shows up in the future, comes along as a readable alias.
  async sha(): Promise<string> {
    const { stdout } = await this.runGit(['-C', this.dir, 'rev-parse', 'HEAD'])
    return stdout.trim()
  }

  async readFile(relPath: string): Promise<string> {
    return readFile(resolveInside(this.dir, relPath), 'utf8')
  }

  // "Does the working copy exist" is a filesystem fact, so ask the filesystem, **not** this.run.
  // Going through this.run would mean the injected git runner also decides "whether to clone" — so
  // any test stand-in would make every path look like an already-cloned repo, and ensure()'s clone
  // branch would never be reached and therefore never tested.
  private async isRepo(): Promise<boolean> {
    return access(join(this.dir, '.git')).then(
      () => true,
      () => false,
    )
  }

  // The single exit for all git calls. The credential is given only to the two calls that really have
  // to go over the network (clone / fetch) — the local reset / rev-parse have no use for it, so they
  // do not get it.
  private async runGit(
    argv: string[],
    call: GitCall = LOCAL,
  ): Promise<{ stdout: string; stderr: string }> {
    const auth = call.credential ? this.authInvocation() : { args: [], env: {} }
    const ms = gitBudgetMs(call, this.timeouts)
    return withDeadline(
      this.run('git', [...auth.args, ...argv], {
        // scan family 9: never spread the whole ambient process.env into the child — this process's
        // own env carries the backend's database URLs and its own GitLab / model-provider
        // credentials, none of which a cloned docs source has any business seeing, and a repository
        // config inside a freshly cloned third-party source could otherwise hand them to a program
        // IT names. `gitChildEnv` is the one allowlist builder every git spawn in this backend goes
        // through (git-run.ts); it already sets GIT_TERMINAL_PROMPT=0 unconditionally, which is what
        // makes the credential helper's failure mode an error rather than a hang on a terminal this
        // process does not have.
        env: gitChildEnv(auth.env),
        timeout: ms,
        killSignal: 'SIGKILL', // a hung git will not honor any signal politer than this one
      }),
      ms + this.timeouts.killGraceMs,
      this.cfg.id,
    )
  }

  // The resolved plaintext only lives in this return value, is handed to runGit to be assembled into
  // the env of **one** execFile call, and then disappears together with that call. It is not cached
  // and not assigned back to any field — caching would stretch the window right back out to the full
  // lifetime of the process.
  private authInvocation(): { args: string[]; env: NodeJS.ProcessEnv } {
    return buildAuthInvocation(
      this.#credential(),
      this.cfg.username ?? DEFAULT_GIT_USERNAME,
      httpOrigin(this.cfg.remote),
    )
  }
}
