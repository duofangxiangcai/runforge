import { Logger } from '@nestjs/common'
import { mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { dirname, resolve, sep } from 'node:path'

// The one door between the agent lane and the chain's working tree. A port rather than direct `fs`
// calls in `apply.ts`, so that applying a change set is testable against a map: every case about
// WHAT is applied is then a statement about the change set, and only the cases in this file's own
// spec touch a disk.
//
// The containment check is here rather than in the caller because this is the last place before a
// real write. `readChangeSet` already refuses a path that leaves the wiki and `parseUnifiedDiff`
// refuses one again when the patch is read, so this is the middle lock of three on one door; it
// stays because the way that clause fails is by letting something through silently.

export class WorkspacePathError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WorkspacePathError'
  }
}

/**
 * Whether a page path names git's own directory anywhere along it.
 *
 * MEASURED against the compiled tree before this existed: `.git/hooks/pre-push` and `.git/config`
 * both resolved to a real file inside the clone and neither guard on the way refused them, while
 * `../escape.md` was refused. The path of a draft piece is chosen by the MODEL, so that was a model
 * writing a hook and a repository config into the workspace, and the write is INVISIBLE: git never
 * puts `.git/` into a diff, so the piece reached no mechanical check, no doc reviewer and no human
 * confirmation, with an ordinary looking draft beside it. What `.git/config` then buys is a program
 * git runs with this process's credential in its environment, measured with real git in
 * `kb/write/git-run.ts`'s `NO_REPO_PROGRAM_ARGS`.
 *
 * REFUSED AT ANY DEPTH rather than only as the first segment, and that is a decision rather than
 * caution. Only the first segment is the clone's own repository, but a `.git` deeper down is a
 * repository of its own, and a `.git` FILE down there is a gitlink that makes the directory above
 * it a submodule: the same door with one step in front of it, read by git and shown to nobody as a
 * page. The second reason is that git refuses such a path itself, in `verify_path`, so a piece let
 * through here would die in `git apply` after the model had already been paid for the round, which
 * is the very failure `change-set.ts`'s `outsideWiki` exists to move one step earlier.
 *
 * Compared against a NORMALIZED spelling, because the filesystems this runs on do not compare the
 * way a naive string does. Case is folded, since `.GIT` and `.Git` are the same directory on
 * Windows and on macOS. Trailing dots and spaces are stripped, because Win32 strips them before a
 * name reaches the disk, so `.git.` and `.git ` both open `.git`. `git~1` is refused as well, the
 * 8.3 alias NTFS keeps for it. And only what stands before a colon is compared, so the alternate
 * data stream spelling `.git::$INDEX_ALLOCATION` cannot walk past. These are the same four
 * spellings git's own `core.protectNTFS` knows about, which is where the list comes from.
 *
 * `.gitignore` and `.gitattributes` stay ALLOWED: they are ordinary files in the working tree, they
 * appear in a diff like any page, and neither names a program without a `.git/config` to name it
 * in. Refusing them would be a rule about wiki content, which is not this guard's business.
 */
export function namesGitDir(path: string): boolean {
  return path.split(/[/\\]/).some((segment) => {
    const name = stripTrailingDotsAndSpaces(segment.split(':')[0].toLowerCase())
    return name === '.git' || name === 'git~1'
  })
}

// `/[. ]+$/` as a scan from the end: the regex re-scans a long run of dots and spaces from every
// start position before failing at the end anchor, and the path here comes from the agent.
function stripTrailingDotsAndSpaces(name: string): string {
  let end = name.length
  while (end > 0 && (name[end - 1] === '.' || name[end - 1] === ' ')) end--
  return name.slice(0, end)
}

export interface WorkspaceFilesPort {
  // `null` means the page is not there, which a removal has to tell apart from an empty page.
  read(root: string, path: string): Promise<string | null>
  write(root: string, path: string, content: string): Promise<void>
  // Idempotent: a page already gone is the outcome this asks for.
  remove(root: string, path: string): Promise<void>
}

/**
 * The absolute file a page path names inside one chain's workspace, or a refusal.
 *
 * The comparison is against `base + sep`, never a bare `startsWith(base)`: a sibling directory
 * whose name merely begins with the root's (`chain-1` and `chain-1-two`) would otherwise pass, and
 * that is another chain's draft. The root itself is refused by the same clause, because the root is
 * a directory and never a page.
 *
 * `.git` is refused by its own clause and not by that one, because it does NOT leave the workspace:
 * it is the one place inside it that is not a page (`namesGitDir`). The check is on the path as the
 * model WROTE it rather than on the resolved name, so a server whose workspace root happens to sit
 * under a `.git` directory of its own stays usable.
 */
export function workspaceFile(root: string, path: string): string {
  if (namesGitDir(path)) {
    throw new WorkspacePathError(
      `page path ${JSON.stringify(path)} names git's own ".git" directory, which is not a page ` +
        'and never appears in a diff, so nothing downstream could see the write',
    )
  }
  const base = resolve(root)
  const full = resolve(base, path)
  if (!full.startsWith(base + sep)) {
    throw new WorkspacePathError(`page path ${JSON.stringify(path)} leaves the workspace`)
  }
  return full
}

export class NodeWorkspaceFiles implements WorkspaceFilesPort {
  private readonly logger = new Logger(NodeWorkspaceFiles.name)

  // The workspace reaper reads only the root's mtime, its direct entries and git's markers. An
  // in-place edit of a nested page changes none of them, so every mutation here stamps the root
  // itself. A failed stamp must not fail a write that already succeeded: log and go on.
  private async touchRoot(root: string): Promise<void> {
    try {
      const now = new Date()
      await utimes(resolve(root), now, now)
    } catch (err) {
      this.logger.warn(`could not stamp workspace root ${root}: ${(err as Error).message}`)
    }
  }

  async read(root: string, path: string): Promise<string | null> {
    // Resolved BEFORE the try, so the guard's refusal cannot be caught below and reported as a
    // missing page. A path that leaves the workspace answering `null` would read as "there is
    // nothing there", which is the one answer that invites a caller to write it.
    const file = workspaceFile(root, path)
    try {
      return await readFile(file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw err
    }
  }

  async write(root: string, path: string, content: string): Promise<void> {
    const file = workspaceFile(root, path)
    // A new page can name a directory the wiki does not have yet. The directory is created under
    // the root the guard above already established, so `recursive` creates nothing outside it.
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, content, 'utf8')
    await this.touchRoot(root)
  }

  async remove(root: string, path: string): Promise<void> {
    await rm(workspaceFile(root, path), { force: true, maxRetries: 3 })
    await this.touchRoot(root)
  }
}
