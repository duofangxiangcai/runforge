import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { parseUnifiedDiff } from './diff'
import {
  gitCallEnv,
  gitFailureText,
  isSafeSegment,
  isSafeWikiName,
  noRepoPrograms,
  runGitProcess,
  type GitRun,
} from './git-run'
import type {
  DiffFile,
  DraftPage,
  WorkspaceMaterial,
  WriteWorkspace,
  WriteWorkspacePort,
} from './write-shapes'
import {
  DraftBaseUnreachableError,
  UnsafeWorkspaceNameError,
  WorkspaceConflictError,
  WorkspaceDirectoryMissingError,
  WorkspaceGitError,
  type WorkspaceCollision,
  type WorkspaceCollisionKind,
} from './git-workspace.errors'
import { errorMessage } from '../../util/error-message'
import type { GitWorkspaceConfig } from './git-workspace-config'

// The fetch-only git workspace a chain works in (D1). A wiki IS a git repository, which the corpus
// states itself (`know-knowledge-and-context-architecture.md:233`), so a draft is a diff in a
// working clone of it rather than an abstract object with prose in it (plan 5.1).
//
// ONE property outranks everything else in this file, and it is the reason the file exists rather
// than the agent simply being handed a clone (plan 5.1 point 1):
//
//   "The workspace holds no push credential. A clone plus a remote plus a token in reach of the
//    agent is a bypass of this entire package. The clone is fetch-only, the push happens
//    server-side under the grant, and the agent never has a path to origin."
//
// Three things follow, and each one is a line of code below rather than a hope:
//
//   * the READ credential travels in the ENVIRONMENT of the one git call that needs it, never in
//     the clone URL (which git persists into `.git/config`) and never in argv (which is readable
//     machine wide);
//   * after the clone the workspace is SCRUBBED: the origin push URL points at a transport that
//     does not exist, and the repository answers no credential helper, so a helper left on the host
//     cannot supply one either;
//   * the scrubbing is re-applied on every server-side touch, because the directory is one an agent
//     has had its hands in.
//
// The patch this file produces is the draft, and the draft id is a hash over `(wiki, base, patch)`
// (`write-shapes.ts`'s `Draft`). So the patch has to be STABLE: a byte that changes because of a
// config setting on the host would change the identity of a draft nobody edited, and a confirmation
// given on the old id would stop applying to it. Every flag on the diff command below is there for
// that.

// ---------------------------------------------------------------------------------------------
// What stays in this unit
// ---------------------------------------------------------------------------------------------
//
// The plumbing itself lives in `git-run.ts`: the runner and its `GitRun` seam, the timeout budgets
// and the deadline, the credential environment, the redactor, the failure text and the safe-name
// predicates. It used to be here AND in `gitlab-wiki-writer.ts`, one copy each, which is how a
// redactor that learns a new place a token can appear leaks it from the other copy forever. What
// stays here is what is a statement about THIS unit rather than about git: the scrubbing and the
// flags that make the patch stable. The errors this unit raises by name sit beside it, in
// `git-workspace.errors.ts`.

// Where the origin push URL is pointed after the clone. Deliberately NOT a reachable host with a
// credential that fails: `no-push` is not a git transport, so a push dies inside git, offline,
// before a packet leaves the machine, and it says the name of the scheme while doing it. A
// `.invalid` host (RFC 2606) is in there too, so the string reads as unreachable even to somebody
// who does not know how git resolves a transport.
const NO_PUSH_URL = 'no-push://write-gate.invalid/the-workspace-holds-no-push-credential'

// The flags that make the patch stable, and the reason each one is not decoration:
//
//   * `--no-color`: `color.ui=always` on the host would put escape sequences in the draft.
//   * `--no-ext-diff`: an external diff program produces something that is not a unified diff at
//     all, and this patch is applied mechanically later.
//   * `--no-textconv`: textconv filters are enabled BY DEFAULT for `git diff`, and git's own
//     documentation says the result "cannot be applied". A wiki carrying a `.gitattributes` with a
//     textconv driver would hand over a patch that reads well and writes nothing.
//   * `--no-renames`: rename detection is a similarity heuristic driven by `diff.renames`, so it is
//     off. A rename then arrives as a removal plus an addition, which is the shape the classifier
//     wants anyway (`write-shapes.ts:39-41`): every removal is forced to a human confirmation, and
//     a rename removes the old page.
//   * `--src-prefix` / `--dst-prefix`: `diff.noprefix` or `diff.srcPrefix` on the host would emit
//     paths the patch parser cannot resolve, and the parser fails closed on those
//     (`diff.ts`'s `MalformedPatchError`), so a host setting turns every draft into a refusal.
//   * `--unified=3` and `diff.algorithm`: both change the BYTES of a patch that describes the same
//     change, and the bytes are the draft's identity.
const DIFF_ARGS = [
  '-c',
  'diff.algorithm=myers',
  'diff',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--no-renames',
  '--unified=3',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  'HEAD',
  '--',
]

// A new wiki page is an UNTRACKED file, and `git diff` ignores untracked files. `--intent-to-add`
// puts an empty index entry there, which is what makes `git diff HEAD` report the file as an
// addition WITH its content, and it is preferred over `git diff --no-index` because one command
// then produces the whole draft: no stitching of several diffs, and therefore no order to get
// wrong in a text whose bytes are the draft's identity.
//
// `--force` is deliberate. A page the wiki's own `.gitignore` matches would otherwise be missing
// from the draft, and a draft that hides a file is worse than one that shows an unexpected file:
// the person confirms what the diff shows, so an invisible page is a change that silently never
// lands, while a visible one is somebody's decision.
//
// `:/` rather than `.`, so the pathspec is the repository root and not whatever the cwd happens to
// be.
const ADD_INTENT_ARGS = ['add', '--intent-to-add', '--force', '--', ':/']

// Where the draft is parked for the moment the clone spends moving onto the fetched commit. Under
// `.git/` rather than in the working tree, because everything in that tree is a page of the draft
// and a file beside the pages would be a page the next diff carries. It is removed again in the same
// call, and `dispose` takes the whole directory anyway.
const REAPPLY_PATCH = '.git/kb-write-reapply.patch'

// The flags of the re-apply, each one there for the reason every flag on `DIFF_ARGS` is there:
//
//   * `--3way`: a plain apply refuses the moment a context line has moved, so a draft would be lost
//     over an upstream change that touches none of its own lines. The 3-way falls back to the merge
//     git would do itself and leaves its conflict markers in the tree, which is what makes a
//     conflict something the agent can resolve rather than an outcome somebody has to guess at.
//   * `--whitespace=nowarn`: a wiki's own `.gitattributes`, or a `core.whitespace` in the clone, can
//     turn a whitespace difference into an ERROR and refuse the whole patch. The draft's own bytes
//     are not this call's to judge: they were already drafted, reviewed and in several cases
//     confirmed, and this call only puts them back where they were.
const APPLY_ARGS = ['apply', '--3way', '--whitespace=nowarn']

// The same patch put back where it came from, after a re-apply that failed outright. No `--3way`,
// because this one has to apply EXACTLY: it is going back onto the commit it was taken from, and a
// three-way merge of a patch against its own base would only paper over a workspace that is no
// longer what it was.
const RESTORE_ARGS = ['apply', '--whitespace=nowarn']

// A full commit id, SHA-1 or SHA-256. What a draft records as its base, and the only shape `reopen`
// hands to git.
const COMMIT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/

// `git apply --exclude` takes an fnmatch PATTERN rather than a path, so a page whose name carries a
// glob character would exclude the wrong file or nothing at all. Such a name is refused rather than
// guessed at: a miss here would apply a deletion that the collision below exists to hold back, and
// it would do it silently.
const GLOB_CHARACTER = /[*?[\]\\]/

// ---------------------------------------------------------------------------------------------
// One git call
// ---------------------------------------------------------------------------------------------

interface GitCall {
  args: string[]
  cwd: string
  // What this call is called in a failure message. A caller has to be able to tell "the wiki could
  // not be fetched" from "the draft could not be read".
  what: string
  credential?: boolean
}

// The credential environment and the redacted failure text both come from `git-run.ts`, and the
// error class is this unit's own: `WorkspaceGitError` and the writer's `WikiWriteGitError` are
// different diagnoses for a caller to catch, while the TEXT is one thing with one redactor behind
// it. The config is passed straight through as the credential scope, which it satisfies
// structurally: this file never has to say again that a read token goes in the environment.
//
// EVERY call goes through `noRepoPrograms`, and it is this function rather than each call site
// because a hardening flag somebody has to remember is a hardening flag that is missing from the
// one call it mattered on. What it stops is a file in the clone becoming a program git runs: the
// clone is the directory the agent writes its draft into, and MEASURED with real git, a hook lying
// there runs during the credentialed fetch below with `Authorization: Basic <token>` in its
// environment (`git-run.ts`'s `NO_REPO_PROGRAM_ARGS` carries the measurement and the reasoning).
// The clone call itself is no exception: it runs in the server's own root, where the flags cost
// nothing, and leaving it out would make the rule "every call but one".
async function runGit(run: GitRun, config: GitWorkspaceConfig, call: GitCall): Promise<string> {
  try {
    return await run(noRepoPrograms(call.args), {
      cwd: call.cwd,
      env: gitCallEnv(config, call.credential === true),
    })
  } catch (err) {
    throw new WorkspaceGitError(gitFailureText(call.what, err, [config.token]))
  }
}

// ---------------------------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------------------------

// The predicates are shared (`git-run.ts`) and the refusal is not: the message says what this unit
// was asked for, and the id and the wiki name fail for different reasons.
function assertSafeChain(chain: string): void {
  if (!isSafeSegment(chain)) {
    throw new UnsafeWorkspaceNameError(
      `chain id ${JSON.stringify(chain)} is not a safe directory name`,
    )
  }
}

function assertSafeWiki(wiki: string): void {
  if (!isSafeWikiName(wiki)) {
    throw new UnsafeWorkspaceNameError(`wiki name ${JSON.stringify(wiki)} is not a project path`)
  }
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  )
}

// ---------------------------------------------------------------------------------------------
// The scrubbing
// ---------------------------------------------------------------------------------------------

// Everything that has to be true of the clone AFTER git is done with it. One function rather than a
// method, because it runs from two places (once after the clone and again on every `refresh`) and
// two copies of this would be two answers to "is this workspace fetch-only".
//
// `--replace-all` on all three, not `remote set-url` and not a plain `config`: git pushes to EVERY
// configured push URL and asks EVERY configured credential helper, so one value left in place next
// to the dead one is a working path to origin. Replacing all values leaves exactly one.
async function scrubWorkspace(
  run: GitRun,
  config: GitWorkspaceConfig,
  dir: string,
  url: string,
): Promise<void> {
  await runGit(run, config, {
    // Belt and suspenders: the credential never enters the URL, so this is already what the clone
    // wrote. It stays so that switching back to the userinfo form cannot silently leave a token in
    // `.git/config` (the same guard `docs-repo.ts:368-371` keeps).
    args: ['config', '--local', '--replace-all', 'remote.origin.url', url],
    cwd: dir,
    what: 'scrub of the origin fetch URL',
  })
  await runGit(run, config, {
    args: ['config', '--local', '--replace-all', 'remote.origin.pushurl', NO_PUSH_URL],
    cwd: dir,
    what: 'scrub of the origin push URL',
  })
  await runGit(run, config, {
    // An empty value RESETS the accumulated helper list, which git builds up from the system
    // config, then the global one, then this repository. Without this line a developer machine with
    // a saved GitLab password (a `store` helper is enough) is a push credential in reach of the
    // agent, and the workspace's own emptiness would not matter at all.
    args: ['config', '--local', '--replace-all', 'credential.helper', ''],
    cwd: dir,
    what: 'scrub of the credential helpers',
  })
}

// ---------------------------------------------------------------------------------------------
// The port
// ---------------------------------------------------------------------------------------------

export class GitWorkspacePort implements WriteWorkspacePort {
  constructor(
    private readonly config: GitWorkspaceConfig,
    private readonly run: GitRun = runGitProcess,
  ) {}

  async open(wiki: string, chain: string): Promise<WriteWorkspace> {
    // Before anything is created, and in this order: a refusal after the mkdir has already put a
    // directory wherever the name pointed.
    assertSafeWiki(wiki)
    assertSafeChain(chain)

    const root = resolve(this.config.root)
    const dir = resolve(root, chain)
    if (await exists(dir)) {
      // Loudly rather than reusing the directory. The tree in there belongs to a chain that is
      // mid-flight, and handing it to a second chain would hand over somebody else's draft, with
      // somebody else's round count and confirmations attached to it (plan 5.1 point 2).
      throw new WorkspaceGitError(
        `a workspace for chain "${chain}" already exists at ${dir}; dispose it first`,
      )
    }

    const { base, url } = await this.cloneInto(wiki, root, dir)

    // `dir` becomes the workspace's `root` on the seam. Note the two meanings of the word in this
    // file, which is why the local names differ from the field: `config.root` is the directory the
    // SERVER owns and keeps one subdirectory per chain in, while a workspace's `root` is that
    // subdirectory, the clone this one chain works in.
    return new GitWorkspace(this.config, this.run, wiki, chain, dir, base, url)
  }

  /**
   * Builds a chain's workspace again from what the draft store kept, for a chain whose workspace
   * this process does not hold: the process that opened it restarted, and the clone was a directory
   * of that process. The tree comes back as the draft was taken from it: a fresh clone, moved to the
   * draft's base, with the draft's patch applied exactly (no three-way merge: the patch goes back
   * onto the commit it was taken against). A later `refresh` then moves it onto the wiki as it now
   * stands, with every rule of the re-apply.
   *
   * A directory a previous process left under the chain's name is removed first. It belongs to this
   * chain (the name is the chain id), it is not held by anybody in this process (the caller asks
   * only for a chain it holds no workspace for), and what it holds past the stored draft is work no
   * draft names. Removing it is what `open` refuses to do for a chain that is still live.
   */
  async reopen(
    wiki: string,
    chain: string,
    at: { base: string; patch: string },
  ): Promise<WriteWorkspace> {
    assertSafeWiki(wiki)
    assertSafeChain(chain)
    // The base is handed to `git reset` below, so it is refused unless it is a commit id: a value
    // starting with a dash would be an option, and anything else is not what a draft records.
    if (!COMMIT_ID.test(at.base)) {
      throw new WorkspaceGitError(
        `the stored draft base ${JSON.stringify(at.base)} is not a commit id, so the workspace of ` +
          `chain "${chain}" cannot be rebuilt from it`,
      )
    }

    const root = resolve(this.config.root)
    const dir = resolve(root, chain)
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
    const { url } = await this.cloneInto(wiki, root, dir)
    try {
      // The base has to be in the branch the clone fetched. A force push to the wiki can take it
      // out, and then no tree can be built: answered by name rather than as the reset's failure.
      const present = await runGit(this.run, this.config, {
        args: ['cat-file', '-e', `${at.base}^{commit}`],
        cwd: dir,
        what: 'check that the draft base is in the wiki branch',
      }).then(
        () => true,
        () => false,
      )
      if (!present) {
        throw new DraftBaseUnreachableError(
          `the stored draft base ${at.base} is no longer in the wiki branch, so the workspace of ` +
            `chain "${chain}" cannot be rebuilt from it`,
        )
      }
      await runGit(this.run, this.config, {
        args: ['reset', '--hard', at.base],
        cwd: dir,
        what: 'move of the rebuilt workspace onto the draft base',
      })
      // `git apply` refuses an empty patch by name, and an empty draft has nothing to put back.
      if (at.patch !== '') {
        const patchFile = resolve(dir, REAPPLY_PATCH)
        await writeFile(patchFile, at.patch, 'utf8')
        try {
          await runGit(this.run, this.config, {
            args: [...RESTORE_ARGS, '--', patchFile],
            cwd: dir,
            what: 'apply of the stored draft onto its base',
          })
        } finally {
          await rm(patchFile, { force: true })
        }
      }
    } catch (err) {
      // A half-built tree is not a workspace anybody may draft from, and leaving it would make the
      // next attempt meet a directory it then has to remove anyway.
      await rm(dir, { recursive: true, force: true, maxRetries: 3 })
      throw err
    }
    return new GitWorkspace(this.config, this.run, wiki, chain, dir, at.base, url)
  }

  // The clone itself, shared by `open` and `reopen`: fetch-only and scrubbed, with the head it
  // stands on. `dir` must not exist.
  private async cloneInto(
    wiki: string,
    root: string,
    dir: string,
  ): Promise<{ base: string; url: string }> {
    // The root is the server's, so it is created if it is not there. `dir` itself is NOT
    // pre-created: `git clone` makes its target directory, and pre-creating it turns a failed clone
    // into an empty directory that the next attempt then refuses (`docs-repo.ts:336-339`).
    await mkdir(root, { recursive: true })

    // A wiki with no commit at all has no branch to clone, so this fails by name for a wiki that
    // has never had a page. That is a boundary rather than an oversight: a diff needs a base, and
    // the first page of an empty wiki has none. `WP-40.10` is the package that migrates real pages,
    // and it starts from a wiki that already holds them.
    const url = this.cloneUrl(wiki)
    await runGit(this.run, this.config, {
      args: [
        'clone',
        // `--branch=<value>` rather than two arguments, and `--` before the operands: a
        // configured branch or URL that starts with a dash is then a value and not an option.
        `--branch=${this.config.branch}`,
        // The chain works on one branch of one wiki (plan 5.1 point 4), so nothing else is
        // fetched.
        '--single-branch',
        // These three are `clone`'s OWN `--config`, which means they are written into the new
        // repository's config and every later git call in it agrees with them. Written as
        // `git -c ... clone` they would apply to the clone alone (`docs-repo.ts:352-357`).
        //
        // `core.symlinks=false` keeps a link in the wiki from being materialized as a real link
        // into wherever it points; the workspace then holds the link's target as text, which is a
        // page, not a door out of the directory.
        '--config',
        'core.symlinks=false',
        // Line endings are pinned so the working tree is byte-for-byte the repository's content on
        // every host. Without it, a Windows default rewrites every page on checkout, and the patch
        // whose bytes are the draft's identity would depend on the machine it was produced on.
        '--config',
        'core.autocrlf=false',
        '--config',
        'core.eol=lf',
        '--',
        url,
        dir,
      ],
      cwd: root,
      what: `clone of wiki "${wiki}"`,
      credential: true,
    })

    await scrubWorkspace(this.run, this.config, dir, url)

    // The commit the diff will be taken against. A diff means nothing without what it applies to,
    // which is why the base is in the draft id's hash and why the writer compares it against the
    // remote head before pushing (`write-shapes.ts:66-69`).
    const base = (
      await runGit(this.run, this.config, {
        args: ['rev-parse', 'HEAD'],
        cwd: dir,
        what: 'rev-parse of the cloned head',
      })
    ).trim()
    return { base, url }
  }

  private cloneUrl(wiki: string): string {
    return `${this.config.baseUrl}/${wiki}.wiki.git`
  }
}

// Not exported: callers hold a `WriteWorkspace` (`write-shapes.ts`), and a second public
// class would be a second thing to code against for no gain.
class GitWorkspace implements WriteWorkspace {
  constructor(
    private readonly config: GitWorkspaceConfig,
    private readonly run: GitRun,
    readonly wiki: string,
    readonly chain: string,
    // The directory the agent may change whatever it needs in, and it is PUBLIC because the seam
    // says so (`write-shapes.ts`'s `WriteWorkspace.root`): the alternative, deriving it from a
    // configured root plus the chain id, would be a second answer to where the workspace is, and
    // the two would disagree the first time this class nests or renames a directory. What makes
    // handing the path out safe at all is the block above: the clone in here holds no credential
    // and no way to push.
    readonly root: string,
    // Never reassigned, not even by `refresh`, which moves the clone's HEAD and leaves this field
    // alone: it is the commit `openChain` reported to the caller as the one to start from. The base
    // a draft is hashed over is the one `material` reads off HEAD next to the patch, so a refreshed
    // workspace produces a draft with a new base and a new id rather than quietly changing the base
    // under a draft that was already confirmed (plan 5.1 point 3, and the ruling of 2026-09-17 that
    // made the re-apply real).
    readonly base: string,
    private readonly url: string,
  ) {}

  async material(): Promise<WorkspaceMaterial> {
    return this.inPresentDirectory(() => this.materialHere())
  }

  private async materialHere(): Promise<WorkspaceMaterial> {
    await runGit(this.run, this.config, {
      args: ADD_INTENT_ARGS,
      cwd: this.root,
      what: 'index of the untracked pages',
    })
    // The base is read HERE, next to the diff, and not taken from `this.base`. The two are the same
    // commit for every ordinary draft, and they come apart in exactly the case plan 5.1 point 3
    // requires: after the wiki moved, `refresh` puts this workspace on the fetched commit and
    // re-applies the draft there, which moves HEAD. A patch taken against the moved HEAD while the
    // material reported the clone-time commit would hash a `(base, patch)` pair that never existed
    // (`write-shapes.ts:76-79`), the writer's compare against the remote head could never succeed,
    // and the recovery the plan describes would be unreachable. So the base travels WITH the patch:
    // both are read from the same HEAD, one call apart.
    //
    // `this.base` stays what it is, the commit the clone stands at, because that is what `openChain`
    // reports to the caller as the commit to start from.
    const base = (
      await runGit(this.run, this.config, {
        args: ['rev-parse', 'HEAD'],
        cwd: this.root,
        what: 'rev-parse of the head the diff is taken against',
      })
    ).trim()

    // `HEAD` and not the index: `git diff` alone compares the INDEX with the working tree and
    // reports nothing for a change the agent staged, which would hand over an empty draft for a
    // workspace full of changes.
    const patch = await runGit(this.run, this.config, {
      args: DIFF_ARGS,
      cwd: this.root,
      what: 'diff against the head of the workspace',
    })

    return { wiki: this.wiki, base, patch, pages: await this.pagesOf(patch) }
  }

  // The pages the checks judge, read from the tree the patch was taken from.
  //
  // The path list comes from `parseUnifiedDiff` rather than from a second git call, so that the
  // pages and the classification cannot disagree: one reader of the patch, and it is the one that
  // fails closed on anything it cannot account for (`diff.ts`'s `MalformedPatchError`). A binary
  // change never gets this far, because that parser refuses it by name.
  private async pagesOf(patch: string): Promise<DraftPage[]> {
    const pages = new Map<string, DraftPage>()
    for (const file of parseUnifiedDiff(patch)) {
      // A removed page has no content left to check and the class decision has already forced it
      // (`write-shapes.ts:54-59`). Handing over content for it would hand over the OLD page as if
      // it were the new one.
      if (file.kind === 'removed') {
        continue
      }
      pages.set(file.path, {
        path: file.path,
        // If the file is gone between the diff and this read, the draft would be internally
        // inconsistent, so the read is allowed to fail: a draft that silently drops a page is the
        // failure this whole unit is arranged against.
        content: await readFile(this.pageFile(file.path), 'utf8'),
      })
    }
    return [...pages.values()]
  }

  // `parseUnifiedDiff` already refuses an absolute path and a `..` segment, so this is the second
  // lock on the same door. It stays because what is read here is what the checks judge and what the
  // writer pushes: a path that left the clone would put a file nobody confirmed into the draft, and
  // the way this clause fails is by letting something through silently.
  private pageFile(path: string): string {
    const full = resolve(this.root, path)
    if (!full.startsWith(this.root + sep)) {
      throw new UnsafeWorkspaceNameError(`page path ${JSON.stringify(path)} leaves the workspace`)
    }
    return full
  }

  // Bring the wiki as it now stands into the workspace, and put the agent's own work back on top of
  // it.
  //
  // **It used to fetch and nothing else**, on the argument that a server-side merge would be the
  // harness authoring a draft and that the merge is the agent's. The developer ruled the other way
  // on 2026-09-17 (ruling 3 of the doc-agent campaign): a commit that lands in the wiki while a
  // chain is open refused the confirm with `stale-base` and named no route forward, so a live run
  // threw away minutes of drafting over a commit that touched none of the drafted pages. The clone
  // is refreshed and the draft re-applied; the refreshed draft goes through review again and needs
  // an authorization of its own; and where the re-apply conflicts, the agent resolves it.
  //
  // The old argument is answered rather than stepped over. What happens below authors NOTHING: it
  // puts the agent's own bytes back, byte for byte, and everywhere the two sides disagree it stops
  // and hands the disagreement to the agent with both versions in the file. The judgement stayed
  // where it was; only the mechanical part moved here, and it had to, because the agent holds no
  // credential and cannot fetch (plan 5.1 point 1).
  //
  // **The security property, and the reason the move is a `reset --hard` rather than anything
  // gentler.** The base travels with the patch (`material` above), so a workspace standing on the
  // fetched commit produces a draft with a NEW base, and a draft id is the content hash over
  // `(wiki, base, patch)` (`write-shapes.ts`'s `Draft`). The refreshed draft is therefore a
  // different draft by construction, and the grant minted for the earlier one names an id that
  // nothing produces any more. The fresh authorization the ruling asks for falls out of the hash,
  // not out of a check somebody has to remember to write.
  async refresh(): Promise<{ head: string }> {
    return this.inPresentDirectory(() => this.refreshHere())
  }

  private async refreshHere(): Promise<{ head: string }> {
    // BEFORE the fetch, and the order is the whole point of the line. The agent has had this
    // directory in its hands since the clone, so the scrubbing is re-applied rather than assumed to
    // still hold: a push URL it put back is taken away again here. Run AFTER the fetch, as it was,
    // a `credential.helper` the agent had written back into `.git/config` would still be configured
    // for the one call in this class that carries the read token, which is the single call in the
    // whole package worth planting a helper for. Scrubbing first costs three local git calls that
    // were going to run anyway, and it means the credentialed call below meets a repository this
    // server has just made fetch-only rather than one it is about to.
    await scrubWorkspace(this.run, this.config, this.root, this.url)

    // The refspec is written out rather than passed as a branch name, so a branch that starts with a
    // dash is a refspec and not an option, and so the remote tracking ref is updated
    // deterministically.
    await runGit(this.run, this.config, {
      args: [
        'fetch',
        '--no-tags',
        'origin',
        `+refs/heads/${this.config.branch}:refs/remotes/origin/${this.config.branch}`,
      ],
      cwd: this.root,
      what: `fetch of wiki "${this.wiki}"`,
      credential: true,
    })

    // `FETCH_HEAD` is what the remote branch points at right now, and reading it moves no local
    // branch, no index and no file in the working tree.
    const head = (
      await runGit(this.run, this.config, {
        args: ['rev-parse', 'FETCH_HEAD'],
        cwd: this.root,
        what: 'rev-parse of the fetched head',
      })
    ).trim()

    // Where the workspace stands, which is what decides whether there is anything to re-apply at
    // all. Read from HEAD rather than from `this.base`: `this.base` is the commit the clone was
    // opened at and never moves, while a second refresh has to compare against the commit the first
    // one left the workspace on.
    const standing = (
      await runGit(this.run, this.config, {
        args: ['rev-parse', 'HEAD'],
        cwd: this.root,
        what: 'rev-parse of the head the workspace stands on',
      })
    ).trim()

    // Nothing moved, so nothing is touched. This is the common answer and it has to stay the cheap
    // one: the workspace already stands where the wiki does, and the draft taken from it is the
    // draft it was, down to the id.
    if (head !== standing) {
      await this.reapply(standing, head)
    }
    return { head }
  }

  // A call that failed in a directory that is gone (the reaper removed it) is reported as exactly
  // that, so the caller learns the workspace has to be built again rather than reading the git
  // failure it caused. Asked only after a failure, so a call that works pays nothing for it.
  private async inPresentDirectory<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call()
    } catch (err) {
      if (!(await exists(this.root))) {
        throw new WorkspaceDirectoryMissingError(
          `the workspace directory of chain "${this.chain}" is gone from ${this.root}`,
        )
      }
      throw err
    }
  }

  // The move itself, and the re-apply of everything the agent had in the tree.
  //
  // The order is what keeps a failure from costing the draft: the patch is taken FIRST, so the work
  // exists outside the working tree before anything in it moves, and the commit it was taken against
  // stays in the object database, so the tree can be put back exactly as it was at any point after
  // that.
  private async reapply(standing: string, head: string): Promise<void> {
    // The draft exactly as `material` would hand it over, taken with the same index step and the
    // same flags. What goes back onto the new commit is the patch whose bytes are the draft's
    // identity, not a second reading of the tree that could differ from it in a byte.
    await runGit(this.run, this.config, {
      args: ADD_INTENT_ARGS,
      cwd: this.root,
      what: 'index of the untracked pages',
    })
    const patch = await runGit(this.run, this.config, {
      args: DIFF_ARGS,
      cwd: this.root,
      what: 'diff of the work to re-apply',
    })

    // What the wiki did to the pages this draft touches, read BEFORE anything moves.
    const files = parseUnifiedDiff(patch)
    const collisions = await this.collisionsWith(standing, head, files)

    // The draft parked ON DISK before anything in the working tree moves, which is what the
    // paragraph above promises. It used to be written after the `reset --hard` below, so between
    // the reset and the write the only copy of the agent's work was a string in this process: a
    // crash, a container eviction or an out-of-space there left a workspace reset to the fetched
    // commit with the draft simply gone, which is the outcome this whole method exists to prevent.
    // Under `.git/` for the reason `REAPPLY_PATCH` gives, and a `reset --hard` does not touch
    // anything in there, so the park survives the move by construction.
    const patchFile = resolve(this.root, REAPPLY_PATCH)
    await writeFile(patchFile, patch, 'utf8')
    try {
      // The move. Everything the agent wrote is in `patchFile` at this point, so a `--hard` reset
      // costs nothing that cannot be put straight back, and it is what makes HEAD the fetched
      // commit and therefore the next draft's base.
      await runGit(this.run, this.config, {
        args: ['reset', '--hard', head],
        cwd: this.root,
        what: 'move of the workspace onto the fetched head',
      })

      // Nothing left to put back, and the move alone is then the whole refresh. Two ways to get
      // here, and `git apply` refuses BOTH by name rather than doing nothing: a chain whose agent
      // has not written anything yet, and a draft whose every page is one of the deletions held
      // back below.
      if (files.length === 0 || files.length === collisions.exclude.length) {
        if (collisions.conflicts.length > 0) {
          throw this.conflictError(head, collisions.conflicts)
        }
        return
      }

      const conflicts = [...collisions.conflicts]
      try {
        // The pages the wiki DELETED while this draft edited them get their old version put back
        // first, which is the one thing that makes the patch apply to them at all: `git apply`
        // refuses a hunk whose file is not in the index rather than reporting it as a conflict. The
        // agent's text then lands as an addition, which is what the page now is, and the path is
        // reported below so that bringing the page back is the agent's decision and not a side
        // effect.
        if (collisions.restore.length > 0) {
          await runGit(this.run, this.config, {
            // `:(literal)` on every one of them, because the operand of `checkout -- <path>` is a
            // PATHSPEC and not a path: REPRODUCED with real git, `git checkout <old> -- 'a*.md'`
            // put a1.md AND a2.md back. A page whose name carries a glob character would therefore
            // restore pages this draft never touched, silently, and restoring is the half of this
            // method that writes wiki content back into the tree. `--exclude` below cannot be
            // fixed the same way (it takes an fnmatch pattern and nothing else), which is why it
            // still refuses such a name outright in `collisionsWith`.
            args: [
              'checkout',
              standing,
              '--',
              ...collisions.restore.map((path) => `:(literal)${path}`),
            ],
            cwd: this.root,
            what: 'restore of the pages the wiki deleted under this draft',
          })
        }

        await runGit(this.run, this.config, {
          args: [
            ...APPLY_ARGS,
            // The deletions this draft carries for pages the wiki changed or deleted itself are
            // held back: those pages stay as the wiki now has them, and the draft's deletion is the
            // agent's to make again against that text. Left in, they would either fail the whole
            // apply or delete a page whose new content nobody in this chain has read.
            ...collisions.exclude.map((path) => `--exclude=${path}`),
            '--',
            patchFile,
          ],
          cwd: this.root,
          what: 're-apply of the draft on the fetched head',
        })
      } catch (err) {
        // A conflict and a broken re-apply are the same exit code, so what tells them apart is the
        // index: git leaves an unmerged entry per path it merged and could not settle. No unmerged
        // path means nothing landed at all, and `git apply` is all or nothing, so the tree goes back
        // to what the agent left and the failure is reported as itself. THE ROLLBACK IS THE POINT
        // OF THIS BRANCH: a refresh that fails must not be a refresh that costs the draft, which is
        // the very thing the ruling above exists to stop.
        const unmerged = await this.unmergedPaths()
        if (unmerged.length === 0) {
          try {
            await this.putBack(standing, patchFile)
          } catch (error_) {
            // A rollback that fails is the worse of the two failures, because the workspace is now
            // neither where the agent left it nor where the refresh wanted it, so it is the one a
            // caller has to read. The re-apply failure travels as its `cause` rather than being
            // dropped, which is what this branch used to do: without it nobody can tell why the
            // rollback was attempted at all, and that is the half that says whether the draft is
            // recoverable.
            throw new WorkspaceGitError(
              `${errorMessage(error_)} (this rollback ` +
                'was attempted because the re-apply failed; that failure is attached as the cause)',
              { cause: err },
            )
          }
          throw err
        }
        conflicts.push(...unmerged.map((path): WorkspaceCollision => ({ path, kind: 'merged' })))
      }

      // The index goes back to matching HEAD while the working tree keeps everything that was just
      // put into it. That is the state every other call in this class expects: `material` registers
      // the untracked pages itself, and it cannot do that over an unmerged entry. It also keeps the
      // conflict markers exactly where the agent has to edit them.
      await runGit(this.run, this.config, {
        args: ['reset', '-q'],
        cwd: this.root,
        what: 'reset of the index after the re-apply',
      })

      if (conflicts.length > 0) {
        throw this.conflictError(head, conflicts)
      }
    } finally {
      // The parked patch is scaffolding and never a page, so it goes whichever way this call ended.
      await rm(patchFile, { force: true })
    }
  }

  // One text for the two places that raise it, so the sentence a caller renders cannot drift from
  // the one the other path produces.
  //
  // ONE CLAUSE PER KIND, and it is a correction rather than a flourish. The single sentence this
  // replaces said "the workspace now stands on that commit with the disagreement left in those
  // pages", which is true of a merged page and FALSE of the other two: a held-back removal and a
  // restored page carry no marker at all, they look exactly like the wiki's own text, and whoever
  // read that sentence went looking in the file for something that is not in it. What is open
  // there is a decision, not an edit, and the clause has to say which.
  private conflictError(
    head: string,
    collisions: readonly WorkspaceCollision[],
  ): WorkspaceConflictError {
    const named = (kind: WorkspaceCollisionKind): string =>
      collisions
        .filter((collision) => collision.kind === kind)
        .map((collision) => collision.path)
        .join(', ')
    const clauses: string[] = []
    const merged = named('merged')
    if (merged !== '') {
      clauses.push(`${merged} carries both versions, with git's conflict markers between them`)
    }
    const restored = named('restored')
    if (restored !== '') {
      clauses.push(
        `${restored} was deleted in the wiki while this draft was editing it and is back in the ` +
          "tree with the draft's text on it and no marker anywhere, so what is open is whether " +
          'the page should exist at all',
      )
    }
    const heldBack = named('held-back')
    if (heldBack !== '') {
      clauses.push(
        `the removal of ${heldBack} was held back because the wiki changed that page, so it ` +
          'stands there as the wiki now has it, with no marker either, and removing it is a ' +
          'decision to make again against that text',
      )
    }
    return new WorkspaceConflictError(
      `the wiki moved to ${head} and the workspace now stands on that commit: ` +
        `${clauses.join('; ')}. All of it has to be settled there before the next draft is taken`,
      head,
      collisions.map((collision) => collision.path),
      collisions,
    )
  }

  // Where the wiki and the draft touch the same page in a way `git apply` cannot report as a
  // conflict. Both shapes involve a DELETION, which is not a hunk that can be merged: git refuses
  // the whole patch instead, which is how a draft used to be lost over one page.
  //
  // Everything else is left to the three-way merge, deliberately: two edits to one page, and two
  // additions of one page, both come back with markers in the file, and a list assembled here would
  // be a second answer to a question git already answers exactly.
  private async collisionsWith(
    standing: string,
    head: string,
    files: readonly DiffFile[],
  ): Promise<{ restore: string[]; exclude: string[]; conflicts: WorkspaceCollision[] }> {
    const upstream = new Map<string, string>()
    const listed = await runGit(this.run, this.config, {
      // `core.quotePath=false` so a page with a non-ASCII name arrives as its own path rather than
      // as a quoted escape, and `--no-renames` for the reason `DIFF_ARGS` gives: a rename is a
      // removal plus an addition here, which is the shape the comparison below reads.
      args: [
        '-c',
        'core.quotePath=false',
        'diff',
        '--no-renames',
        '--name-status',
        standing,
        head,
        '--',
      ],
      cwd: this.root,
      what: 'diff of what the wiki changed since this workspace was opened',
    })
    for (const line of listed.split('\n')) {
      const [status, path] = line.split('\t')
      if (path !== undefined && status !== undefined && status !== '') {
        upstream.set(path, status[0])
      }
    }

    const restore: string[] = []
    const exclude: string[] = []
    const conflicts: WorkspaceCollision[] = []
    for (const file of files) {
      const status = upstream.get(file.path)
      if (status === undefined) {
        continue
      }
      if (file.kind === 'modified' && status === 'D') {
        restore.push(file.path)
        conflicts.push({ path: file.path, kind: 'restored' })
      } else if (file.kind === 'removed') {
        // A page the draft removes and the wiki changed: held back and reported, because the text
        // the draft wanted gone is not the text that is there now. A page BOTH sides removed is held
        // back too and reported to nobody: the outcome the draft asked for is the outcome the wiki
        // already has, so there is nothing for anyone to settle.
        exclude.push(file.path)
        if (status !== 'D') {
          conflicts.push({ path: file.path, kind: 'held-back' })
        }
      }
    }

    const unpatternable = exclude.filter((path) => GLOB_CHARACTER.test(path))
    if (unpatternable.length > 0) {
      throw new WorkspaceGitError(
        `the wiki moved to ${head} and this draft removes ${unpatternable.join(', ')}, whose ` +
          'name cannot be named to git as a pattern, so the re-apply is refused rather than ' +
          'aimed at the wrong page; the workspace is untouched',
      )
    }
    return { restore, exclude, conflicts }
  }

  // The paths git merged and could not settle. Read out of the INDEX rather than by looking for
  // markers in the files, because a page may legitimately contain a line of angle brackets and
  // because this is the answer git itself acts on.
  private async unmergedPaths(): Promise<string[]> {
    const listed = await runGit(this.run, this.config, {
      args: ['-c', 'core.quotePath=false', 'diff', '--name-only', '--diff-filter=U', '--'],
      cwd: this.root,
      what: 'read of the paths the re-apply could not merge',
    })
    return listed
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '')
  }

  // The workspace put back exactly as it was, after a re-apply that applied nothing. The commit is
  // still in the object database and the patch was taken against it, so this restores the tree the
  // agent left rather than an approximation of it, and the chain goes on drafting against the base
  // it already had.
  private async putBack(standing: string, patchFile: string): Promise<void> {
    await runGit(this.run, this.config, {
      args: ['reset', '--hard', standing],
      cwd: this.root,
      what: 'move of the workspace back onto the commit it was drafting against',
    })
    await runGit(this.run, this.config, {
      args: [...RESTORE_ARGS, '--', patchFile],
      cwd: this.root,
      what: 'restore of the draft after a re-apply that did not apply',
    })
  }

  async dispose(): Promise<void> {
    // Explicit rather than a timer: `UC-KNOW-10` ends the life of a draft nobody authorizes and
    // `WP-40.5` decides when (`write-shapes.ts`'s `WriteWorkspace.dispose`). `force` makes it
    // idempotent, because a second collection, or one after an operator cleared the disk, must not
    // turn into an error somebody has to handle; `maxRetries` is for the file a virus scanner or an
    // editor still holds open on Windows.
    await rm(this.root, { recursive: true, force: true, maxRetries: 3 })
  }
}
