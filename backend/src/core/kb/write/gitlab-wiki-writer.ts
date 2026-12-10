import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { draftId } from './draft'
import {
  failureText,
  gitCallEnv,
  gitFailureText,
  isSafeWikiName,
  redactSecrets,
  runGitProcess,
  type GitRun,
} from './git-run'
import { SingleUseGrants, grantTrailerLine, verifyWriteGrant, writeReceipt } from './write-grant'
import type {
  Draft,
  FileChangeKind,
  WikiWriteOutcome,
  WikiWriteRequest,
  WikiWriterPort,
  WriteRefusal,
} from './write-shapes'
import { stripTrailingSlashes } from '../../util/trailing-slash'

// The GitLab wiki writer (`WP-39.6`, D6): the ONLY thing in this system that pushes a wiki page.
//
// Everything else in this package decides. This file acts, so it is the last place a hole can be,
// and it is the only place that holds a credential able to write the wiki (plan decision 1: the
// server holds the secret, the session and the hook hold nothing). Two properties follow, and both
// are code below rather than intent:
//
//   * The write credential never reaches the clone URL, argv, the commit message, an error message
//     or a log line. It travels in the ENVIRONMENT of the two calls that go over the network, and
//     every text that leaves this file goes through the redactor: both mechanisms are shared with
//     the read side in `git-run.ts` (`gitCallEnv:178`, `redactSecrets:212`), which sets out at
//     length why git persists a URL into `.git/config` and why argv is readable machine wide.
//   * The writer works in its OWN directory, never the agent's workspace. The workspace must not
//     hold a push path (plan 5.1 point 1), so a shared directory would put a clone with a
//     credential inside the tree the agent has its hands in. `parseGitlabWikiWriterConfig` refuses
//     such a deployment outright, and the per-write clone is created fresh under the writer's root,
//     so no request can steer it elsewhere.
//
// The order of `write` is the design, not a sequence of convenience. Steps 1 to 4 are the
// authorization and they touch NOTHING: an unverifiable grant, a grant minted for another draft, a
// patch that changed after the grant was minted and a grant presented twice all refuse before a
// single byte is cloned. Only then does the wiki get touched at all.
//
// It also does NOT merge, ever. A moved head is refused, because the merge is the agent's work in
// the workspace and it produces a new draft with a new base and therefore a new id, so the old
// confirmation is void by construction (plan 5.1 point 3).
//
// Nothing in this file logs. That is the cheapest way to keep a write credential out of a log, and
// it costs nothing: every outcome is returned to the caller, which is where the audit row is
// written (`GovernanceService`, plan decision 3).

// ---------------------------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------------------------

export interface GitlabWikiWriterConfig {
  // The wiki platform's base URL, e.g. `https://gitlab.example.com`. A wiki's clone URL is
  // `<baseUrl>/<wiki>.wiki.git`, the same shape the read side builds (`git-workspace.ts`'s
  // `cloneUrl`).
  baseUrl: string
  // Scratch clones for the writer, and a DIFFERENT directory from the agent workspace root.
  root: string
  // The wiki's default branch. It is both what is cloned and what the lease is taken against.
  branch: string
  // The WRITE credential, server side only. This is the one thing in the deployment that can push
  // the wiki, which is why it is required rather than optional: a writer that cannot push is not a
  // writer, and `UnavailableWikiWriter` is the honest binding for that deployment.
  token: string
  // The secret both signatures of `write-grant.ts` are taken under: the grant this writer verifies,
  // and the receipts it leaves in the commit message, one per page the draft touches.
  grantSecret: string
  committer?: { name: string; email: string }
}

// The service identity, defaulted in ONE place. A `.invalid` domain (RFC 2606) is deliberate: the
// address is a label saying which component wrote the commit, not a mailbox anybody can write to,
// and the alternative (a plausible looking address) invites a reply to nowhere. The name is what a
// person reading `git log` in the wiki sees, so it says what wrote the commit rather than who.
export const DEFAULT_WRITE_COMMITTER = {
  name: 'Example Workbench write gate',
  email: 'kb-write-gate@workbench.invalid',
}

// Null means "this deployment cannot write the wiki", and the module then binds
// `UnavailableWikiWriter`, which refuses by name (`wiki-writer.port.ts:18-22`). All four settings
// are required, and each one closes a different failure: without the base URL or the root there is
// nowhere to work, without the token the push fails AFTER the grant has been spent, and without the
// grant secret every grant would be verified against an empty key. That last one is refused twice,
// here and in `verifyWriteGrant` (`write-grant.ts:57-64`), because a gate that passes everything
// while looking healthy is the worst outcome this package has.
export function parseGitlabWikiWriterConfig(
  get: (key: string) => string | undefined,
): GitlabWikiWriterConfig | null {
  const baseUrl = get('KB_WIKI_BASE_URL')?.trim()
  const root = get('KB_WIKI_WRITE_ROOT')?.trim()
  const token = get('KB_WIKI_WRITE_TOKEN')?.trim()
  // Trimmed like every other setting here, and the same way `parseGitWorkspaceConfig` trims its
  // token: a value out of a `.env` file carries trailing whitespace often enough that a secret
  // which differs from the configured one by an invisible character is a real deployment failure,
  // and it would show up as every grant being refused.
  const grantSecret = get('KB_WRITE_GRANT_SECRET')?.trim()
  if (!baseUrl || !root || !token || !grantSecret) {
    return null
  }

  // Plan 5.1 point 1, made impossible by construction rather than by discipline. The writer holds
  // the push credential and the agent workspace must not, so the two directory trees may not
  // overlap in either direction. Refused at config time, so such a deployment gets
  // `UnavailableWikiWriter` rather than a writer that behaves until somebody looks.
  const workspaceRoot = get('KB_WRITE_WORKSPACE_ROOT')?.trim()
  if (workspaceRoot && overlaps(root, workspaceRoot)) {
    return null
  }

  return {
    // A trailing slash is stripped so the clone URL keeps exactly one separator, and because the
    // same string scopes the credential's config key: a stray slash would silently un-scope the
    // header (`git-workspace.ts:91-93`).
    baseUrl: stripTrailingSlashes(baseUrl),
    root,
    branch: get('KB_WIKI_BRANCH')?.trim() || 'main',
    token,
    grantSecret,
  }
}

// Whether two configured directories are the same tree or nested one inside the other. The
// comparison is case insensitive on every platform: on Windows two spellings that differ in case
// ARE the same directory, and on Linux refusing a pair that differs only in case is a false refusal
// an operator fixes by renaming, which is the harmless direction. `sep` is required after the
// prefix, so `/srv/kb-writer` and `/srv/kb-writer-agent` stay two directories rather than one.
function overlaps(a: string, b: string): boolean {
  const left = resolve(a).toLowerCase()
  const right = resolve(b).toLowerCase()
  return left === right || left.startsWith(right + sep) || right.startsWith(left + sep)
}

// ---------------------------------------------------------------------------------------------
// The errors this unit raises by name
// ---------------------------------------------------------------------------------------------

// The wiki name became a path in a URL. Named separately from a git failure for the reason
// `git-workspace.errors.ts`'s `UnsafeWorkspaceNameError` gives: "this name is not a project path"
// and "the wiki could not be reached" are different diagnoses, and a caller that catches everything
// as one thing reports the wrong one.
export class UnsafeWikiNameError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnsafeWikiNameError'
  }
}

// A git call that failed in a way which is NOT a statement about the draft. It is thrown rather
// than returned, and that is deliberate: `WikiWriteOutcome` carries the refusals a caller renders
// (`write-shapes.ts`'s `WikiWriteOutcome`), and there is no kind in it for "the wiki was
// unreachable" or "git is broken". Dressing an infrastructure failure up as `stale-base` or
// `patch-refused` would send somebody to re-author a draft that is perfectly fine. Nothing was
// written either way, so throwing is fail-closed.
export class WikiWriteGitError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WikiWriteGitError'
  }
}

// ---------------------------------------------------------------------------------------------
// Names and the git calls
// ---------------------------------------------------------------------------------------------
//
// The plumbing is `git-run.ts`: the runner and its `GitRun` seam, the timeout budgets (the push and
// the `ls-remote` are on the network budget there), the credential environment, the redactor, the
// failure text and the name predicate. Every one of those used to sit in this file as a second copy
// of the workspace's, which is how a redactor that learns a new place a token can appear keeps
// leaking from the other copy. This file holds the one push credential in the deployment, so it is
// the copy that could not be allowed to fall behind.

// A GitLab project path legitimately carries slashes (`group/project`), so the name is checked
// segment by segment. This is the second lock on the door the workspace guards: the draft id is a
// hash over the wiki name, so a grant CAN name a draft whose wiki is a traversal, and nothing
// upstream should ever produce one. If something does, it must not reach a repository nobody asked
// about, because the whole gate rests on a chain being bound to one wiki (plan 5.1 point 4).
function assertSafeWiki(wiki: string): void {
  if (!isSafeWikiName(wiki)) {
    throw new UnsafeWikiNameError(`wiki name ${JSON.stringify(wiki)} is not a project path`)
  }
}

// git's own vocabulary for "the ref you expected is not the ref that is there". A lease that failed
// is the only push failure that says something about the base, so everything else (a rejected
// credential, an unreachable host, a server-side hook) stays a `WikiWriteGitError`. Note that
// `[remote rejected]` does not match `[rejected]`: a hook refusing the push is not a moved head.
const LEASE_REJECTION = /stale info|non-fast-forward|fetch first|\[rejected\]/

// The flags of the clone, and why each one is not decoration. The three `--config` values are the
// clone's OWN, so they are written into the new repository and every later call in it agrees with
// them (`git-workspace.ts:450-466`): `core.autocrlf=false` and `core.eol=lf` keep a Windows default
// from rewriting every page on checkout, which would make the patch whose bytes are the draft's
// identity fail to apply on one host and apply on another; `core.symlinks=false` keeps a link in
// the wiki from being materialized as a real link into wherever it points.
//
// The clone is NOT shallow. A shallow clone makes a shallow push, which servers may refuse and
// which turns a write into a diagnosis nobody can make from the outside. The cost is recorded
// rather than argued: a wiki with a long history is cloned once per write.
function cloneArgs(url: string, dir: string, branch: string): string[] {
  return [
    'clone',
    // `--branch=<value>` rather than two arguments, and `--` before the operands: a configured
    // branch or URL that starts with a dash is then a value and not an option.
    `--branch=${branch}`,
    '--single-branch',
    '--config',
    'core.symlinks=false',
    '--config',
    'core.autocrlf=false',
    '--config',
    'core.eol=lf',
    '--',
    url,
    dir,
  ]
}

// `git apply` with no `--3way` and no `--reject`, which is the whole point. Both of those would let
// a patch land in a tree it does not describe: `--3way` merges, and merging here is the harness
// authoring content nobody reviewed (plan 5.1 point 3), while `--reject` would write the hunks that
// applied and leave the rest as `.rej` files, which is a partial write of a confirmed draft. Without
// them apply is all or nothing.
//
// `--whitespace=nowarn` because a whitespace warning is not a reason to refuse a page, and paths in
// the patch stay repository relative: apply refuses an absolute path or a `..` segment on its own,
// and `parseUnifiedDiff` already refused them upstream (`diff.ts` `assertRepositoryPath`).
const APPLY_ARGS = ['apply', '--whitespace=nowarn', '--']

// `--force` for the same reason the workspace stages with it (`git-workspace.ts:161-168`): a page
// the wiki's own `.gitignore` matches would otherwise be missing from the commit, and a draft that
// silently drops a page is worse than one that shows an unexpected page. `:/` rather than `.`, so
// the pathspec is the repository root and not whatever the cwd happens to be.
const ADD_ARGS = ['add', '--all', '--force', '--', ':/']

// ---------------------------------------------------------------------------------------------
// The commit message
// ---------------------------------------------------------------------------------------------

// A git subject stays on one line and short, so the log reads as a log.
const SUBJECT_LIMIT = 72

// Control characters, as escapes rather than literals, so this line is visible to the next reader.
// The rule that fires here exists to catch a control character somebody pasted in by accident, and
// this is the opposite: matching them is the job. Disabled the same way and for the same reason
// `requirement/workspace/git-clone.ts:76` disables it over its own unsafe-URL class.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/g

// A page path is content an AGENT chose, and `parseUnifiedDiff` unescapes git's quoted paths, so a
// path can carry a real line break (`diff.ts`'s `CHARACTER_ESCAPES`). The commit message is where
// the audit trail of plan decision 3 lives, so a path that could inject a line into it could add a
// line that reads as a `Kb-Write-Grant` trailer. `readGrantTrailers` returns every trailer and the
// backstop asks whether ANY of them verifies for the page (`write-grant.ts`), so an injected line
// is one more candidate that verifies for nothing: this is the second lock rather than the only
// one. But a message with fabricated lines in it is not an audit trail anybody should have to read
// twice.
function oneLine(text: string): string {
  return text.replace(CONTROL_CHARACTERS, ' ').replace(/\s+/g, ' ').trim()
}

// One verb per change kind. `DiffFile.kind` is the only thing that knows whether a page was added,
// edited or deleted by the time the draft reaches this file, so it is what the subject is read off.
const VERBS: Record<FileChangeKind, string> = {
  added: 'Add',
  modified: 'Update',
  removed: 'Remove',
}

// The verb of the whole draft, or `Change` when its files disagree. A draft is a diff and may touch
// several pages (plan 5.1 point 5), so "Add" over a diff that also deletes a page would be as wrong
// as the fixed "Update" this replaces. `Change` claims neither an addition nor a removal, and the
// exact per page truth stays in the diff, which is where it is exact. An empty file list (the
// subject then names the wiki rather than a page) keeps `Update`, because nothing there says what
// happened and the neutral verb of the multi-kind case would read as a claim that it was mixed.
function verbOf(draft: Draft): string {
  const kinds = [...new Set(draft.files.map((file) => file.kind))]
  if (kinds.length === 0) return VERBS.modified
  return kinds.length === 1 ? VERBS[kinds[0]] : 'Change'
}

// The subject names the page work and claims nothing. It deliberately does not say "reviewed" or
// "confirmed": this writer verifies a grant and nothing else, and the verifiable claim is the
// receipt in the trailer. A subject asserting a review would be a statement about work this
// component did not see.
//
// The VERB is part of that claim rather than decoration, which is why it is no longer a constant:
// a person reading `git log` reads the subject and not `--name-status`, so "Update" over a
// commit that created a page, or deleted one, is a small false statement in the one place the audit
// trail of plan decision 3 is read by eye.
function subjectOf(draft: Draft): string {
  const first = oneLine(draft.files[0]?.path ?? '')
  const page = first === '' ? `the ${oneLine(draft.wiki)} wiki` : first
  const verb = verbOf(draft)
  const more = draft.files.length - 1
  const pageWord = more === 1 ? 'page' : 'pages'
  const subject = more > 0 ? `${verb} ${page} and ${more} more ${pageWord}` : `${verb} ${page}`
  return subject.length > SUBJECT_LIMIT ? `${subject.slice(0, SUBJECT_LIMIT - 3)}...` : subject
}

// One receipt per path the draft touches, in the draft's own file order.
//
// ADDED, MODIFIED AND REMOVED alike, and the removals are the reason this is spelled out: a delete
// is a write the backstop has to recognise, and `UC-KNOW-12` forces every removal inside the chain,
// so a deletion that reached the wiki with a confirmation behind it must not read as a raw one. The
// event checks see a delete event with no page left to read, and the trailer is then the only thing
// that distinguishes it from somebody removing a rule by hand (`event-checks.ts`, the delete case).
//
// Why one per page rather than one per commit: the receipt is signed over the page as well as the
// wiki (plan decision 3, "a signature over the draft and page"), and the backstop judges one page
// per event. A commit carrying a single receipt would therefore be read as a bypass on every page of
// a multi-page write but one, and a draft is a diff that may touch several pages (plan 5.1 point 5).
//
// Deduplicated, order preserving. A diff yields each path once (`parseUnifiedDiff`), so this only
// fires for a draft object assembled by hand, and two identical trailer lines in one message would
// say nothing the first one does not.
function receiptsFor(draft: Draft, secret: string): { path: string; receipt: string }[] {
  const seen = new Set<string>()
  const receipts: { path: string; receipt: string }[] = []
  for (const file of draft.files) {
    if (seen.has(file.path)) continue
    seen.add(file.path)
    receipts.push({
      path: file.path,
      receipt: writeReceipt(draft.wiki, file.path, draft.id, secret),
    })
  }
  return receipts
}

// ---------------------------------------------------------------------------------------------
// The writer
// ---------------------------------------------------------------------------------------------

// A fresh object per refusal rather than one shared constant: the outcome travels to a caller that
// renders and may annotate it, and a shared instance would be one object every refusal points at.
const refused = (refusal: WriteRefusal): WikiWriteOutcome => ({ kind: 'refused', refusal })
const noGrant = (): WikiWriteOutcome => refused({ kind: 'no-grant' })

// The prefix of the per-write scratch directory. It is created by `mkdtemp`, so the writer names
// its own directory and no part of a request reaches it.
const SCRATCH_PREFIX = 'write-'

interface GitCall {
  args: string[]
  cwd: string
  // What this call is called in a failure message. A caller has to be able to tell "the wiki could
  // not be cloned" from "the commit could not be made".
  what: string
  credential?: boolean
}

export class GitlabWikiWriter implements WikiWriterPort {
  private readonly run: GitRun
  private readonly now: () => number
  private readonly grants: SingleUseGrants
  private readonly committer: { name: string; email: string }
  // Everything this writer must never let out in a text a person reads, in one list, so no call site
  // has to remember the second one. The grant secret is in it even though git never sees it: a
  // failure message assembled from several sources is exactly where an assumption like that stops
  // holding, and plan decision 3 turns a leaked grant secret into the power to forge the receipt
  // every landed commit carries.
  private readonly secrets: readonly string[]

  constructor(
    private readonly config: GitlabWikiWriterConfig,
    opts: { run?: GitRun; grants?: SingleUseGrants; now?: () => number } = {},
  ) {
    this.run = opts.run ?? runGitProcess
    this.now = opts.now ?? Date.now
    // The spend store is handed in when several writers have to share one, and defaulted here so a
    // caller cannot forget to pass one and get a writer whose grants are good forever. The clock
    // goes with it, so holding time still in a test holds it still for the expiry pruning too.
    this.grants = opts.grants ?? new SingleUseGrants(() => this.now())
    this.committer = config.committer ?? DEFAULT_WRITE_COMMITTER
    this.secrets = [config.token, config.grantSecret]
  }

  async write(request: WikiWriteRequest): Promise<WikiWriteOutcome> {
    const { draft } = request

    // 1. The grant has to verify at all. Everything downstream rests on this one call, which is why
    //    it happens here and not at the route: a call that reaches the writer without a grant fails
    //    in the writer (`write-shapes.ts`'s `WikiWriteRequest.grant`).
    const payload = verifyWriteGrant(request.grant, this.config.grantSecret, this.now())
    if (payload === null) {
      return noGrant()
    }

    // 2. And it has to name THIS draft in THIS chain. A grant minted for an earlier draft of the
    //    same chain would let a confirmation given on a typo fix write the next round's rule
    //    change, and a draft is addressed as `(chain, id)` because two chains can legitimately hold
    //    the same id with different confirmations behind them (`write-shapes.ts`'s `Draft`).
    if (payload.draftId !== draft.id || payload.chain !== draft.chain) {
      return noGrant()
    }

    // 3. Re-hash what is about to be pushed. Plan 5.1 point 2 at the last possible moment: the id
    //    IS the content hash over `(wiki, base, patch)`, so a draft object whose patch was changed
    //    after the grant was minted no longer hashes to the id the grant names. This is why there
    //    is no `diff-changed` refusal kind (`write-shapes.ts`'s `WriteRefusal`): the changed diff
    //    is a DIFFERENT draft and the old grant does not name it, so there is no check to forget.
    if (draftId(draft.wiki, draft.base, draft.patch) !== draft.id) {
      return noGrant()
    }

    // 4. Single use. The receipt this write leaves behind is public in the commit message, so a
    //    replayable grant would turn the audit trail into a credential (plan decision 3).
    if (!this.grants.consume(request.grant, payload.exp)) {
      return noGrant()
    }

    // The last moment before the name becomes a URL. After the grant checks, so a call with no
    // grant learns nothing about which names exist.
    assertSafeWiki(draft.wiki)

    return this.push(draft)
  }

  // Everything from here on touches the wiki, and every exit goes through the same `finally`.
  private async push(draft: Draft): Promise<WikiWriteOutcome> {
    const root = resolve(this.config.root)
    await mkdir(root, { recursive: true })
    // One directory per write, named by `mkdtemp` and removed below. Two writes can be in flight at
    // once and they must not share a tree, and a directory left over from a crashed write must not
    // be adopted by the next one: the clone in there carries the push credential's reach.
    const scratch = await mkdtemp(join(root, SCRATCH_PREFIX))
    try {
      const repo = join(scratch, 'wiki')
      await this.git({
        args: cloneArgs(this.cloneUrl(draft.wiki), repo, this.config.branch),
        cwd: scratch,
        what: `clone of wiki "${draft.wiki}"`,
        credential: true,
      })

      // 5. The remote head, which is what the freshly cloned branch points at. A moved head is
      //    refused and NOT merged: the merge is the agent's work in the workspace, and it produces
      //    a new draft with a new base and a new id, so the old confirmation is void by
      //    construction (plan 5.1 point 3).
      const head = (
        await this.git({ args: ['rev-parse', 'HEAD'], cwd: repo, what: 'read of the cloned head' })
      ).trim()
      if (head !== draft.base) {
        return refused({ kind: 'stale-base', base: draft.base, head })
      }

      // 6. Apply the patch. The file is written OUTSIDE the clone, one directory up: inside it, the
      //    staging below would commit the patch itself as a wiki page. The bytes go to disk
      //    verbatim, because those bytes are the draft's identity.
      const patchFile = join(scratch, 'draft.patch')
      await writeFile(patchFile, draft.patch, 'utf8')
      try {
        await this.git({
          args: [...APPLY_ARGS, patchFile],
          cwd: repo,
          what: `apply of the draft to base ${draft.base}`,
        })
      } catch (err) {
        // Not a stale base and not a missing grant: the base still matches the remote head exactly,
        // so this is a patch that cannot be trusted and it gets its own kind (`write-shapes.ts`'s
        // `patch-refused` kind). The detail carries git's own words, redacted, because the only
        // useful answer to "why was my draft refused" is the text that failed.
        return refused({ kind: 'patch-refused', detail: this.detailOf(err) })
      }

      // 7. Commit, with ONE receipt per page as git trailers. The GRANT is internal and appears
      //    nowhere; the RECEIPT is public and is the whole point of plan decision 3: a landed commit
      //    that carries none is visible to the event check of D7 as a bypass.
      await this.git({ args: ADD_ARGS, cwd: repo, what: 'staging of the applied draft' })
      const receipts = receiptsFor(draft, this.config.grantSecret)
      await this.git({
        args: [
          // Per command, so the writer never depends on the machine's git config: a server with no
          // global identity would otherwise fail every commit, and one carrying a developer's
          // identity would attribute the gate's write to a person.
          '-c',
          `user.name=${this.committer.name}`,
          '-c',
          `user.email=${this.committer.email}`,
          'commit',
          // A host with `core.hooksPath` set would otherwise run somebody else's script inside the
          // one write path this system has.
          '--no-verify',
          // Two `-m` values become subject, blank line, body, which puts every trailer at column 0
          // where `readGrantTrailers` looks for them (`write-grant.ts`). The trailers are joined
          // into ONE body rather than passed as one `-m` each, so the block reads as a block and not
          // as a paragraph per page.
          '-m',
          subjectOf(draft),
          '-m',
          // `ai-auto` closes the block: the repo's pre-receive hook refuses any branch commit
          // without the trailer (`ai-contribution-rule.ts`), wikis included, and a grant proves a
          // confirmation, not that a person reviewed the page, so no stronger value is claimed.
          [
            ...receipts.map((entry) => grantTrailerLine(entry.receipt)),
            'AI-Contribution: ai-auto',
          ].join('\n'),
        ],
        cwd: repo,
        what: 'commit of the applied draft',
      })
      const commit = (
        await this.git({ args: ['rev-parse', 'HEAD'], cwd: repo, what: 'read of the new commit' })
      ).trim()

      // 8. The push is a compare-and-swap against the recorded base. Step 5 cannot close the race
      //    on its own: somebody can push between the head read and this call, and then a
      //    fast-forward would land the confirmed draft on a wiki it was never reviewed against.
      //    That is why the plan calls this a force-with-lease-style compare (plan 5.1 point 3).
      try {
        await this.git({
          args: [
            'push',
            `--force-with-lease=refs/heads/${this.config.branch}:${draft.base}`,
            'origin',
            `HEAD:refs/heads/${this.config.branch}`,
          ],
          cwd: repo,
          what: `push to wiki "${draft.wiki}"`,
          credential: true,
        })
      } catch (err) {
        const text = failureText(err)
        if (!LEASE_REJECTION.test(text)) {
          throw new WikiWriteGitError(redactSecrets(`git push failed: ${text}`, this.secrets))
        }
        // Re-read the head AFTER the rejection: the lease failing means the wiki moved since step
        // 5, so the value read there is stale and the refusal has to name where the wiki actually
        // stands.
        return refused({
          kind: 'stale-base',
          base: draft.base,
          head: await this.remoteHead(repo, draft.wiki),
        })
      }

      // `grantId` names the receipt of the FIRST touched path, in the draft's own file order, and it
      // is one of several: the commit carries one receipt per page (step 7), so nobody may read this
      // field as "the" receipt of a multi-page write. It is the caller's handle on the write and the
      // audit row's, and the commit message is where the complete set lives.
      return { kind: 'written', commit, grantId: receipts[0]?.receipt ?? '' }
    } finally {
      // In a `finally`, so a refused write and a thrown one leave no directory behind either.
      // `force` makes it idempotent and `maxRetries` is for the file a virus scanner or an editor
      // still holds open on Windows (`git-workspace.ts`'s `dispose`).
      await rm(scratch, { recursive: true, force: true, maxRetries: 3 })
    }
  }

  // Where the wiki stands right now, read off the remote and without moving a local ref, an index
  // or a file. An unreadable answer is thrown rather than guessed: a refusal naming an invented head
  // would send somebody to merge against a commit that does not exist.
  private async remoteHead(repo: string, wiki: string): Promise<string> {
    const ref = `refs/heads/${this.config.branch}`
    const out = await this.git({
      args: ['ls-remote', '--exit-code', 'origin', ref],
      cwd: repo,
      what: `read of the remote head of wiki "${wiki}"`,
      credential: true,
    })
    const head = out.trim().split(/\s+/)[0] ?? ''
    if (!/^[0-9a-f]{40,64}$/.test(head)) {
      throw new WikiWriteGitError(
        `the push to wiki "${wiki}" was rejected and ${ref} could not be read back afterwards`,
      )
    }
    return head
  }

  // The config is passed straight through as the credential scope, which it satisfies structurally,
  // and the failure text comes back redacted from the same place the workspace gets its own: one
  // redactor, two callers, and the error class stays this unit's own because "the wiki was
  // unreachable" is a different diagnosis from the workspace's.
  private async git(call: GitCall): Promise<string> {
    try {
      return await this.run(call.args, {
        cwd: call.cwd,
        env: gitCallEnv(this.config, call.credential === true),
      })
    } catch (err) {
      throw new WikiWriteGitError(gitFailureText(call.what, err, this.secrets))
    }
  }

  private detailOf(err: unknown): string {
    const detail =
      err instanceof WikiWriteGitError ? err.message : redactSecrets(failureText(err), this.secrets)
    return detail === '' ? 'git gave no reason' : detail
  }

  private cloneUrl(wiki: string): string {
    return `${this.config.baseUrl}/${wiki}.wiki.git`
  }
}
