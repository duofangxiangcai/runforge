import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { Dirent } from 'node:fs'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { BadRequestException, Inject, Injectable, Logger } from '@nestjs/common'
import type { AttachmentRef, RepoRef } from '../requirement.model'
import { renderContextMd } from './context-md'
import {
  ASKPASS_SCRIPT,
  cloneArgs,
  cloneEnv,
  isCleanUrlText,
  isCloneableUrl,
  rebuildCloneUrl,
  redactToken,
  withoutCredentials,
} from './git-clone'
import {
  isBlockedAttachment,
  isExpired,
  repoSlug,
  safeAttachmentName,
  uniqueSlug,
} from './workspace-paths'
import { errorMessage } from '../../core/util/error-message'

const run = promisify(execFile)

export const REQUIREMENT_WORKSPACE_OPTIONS = Symbol('REQUIREMENT_WORKSPACE_OPTIONS')

// Injection-based, so tests can pin down the arguments we hand to git instead of actually
// cloning over the network.
export type GitRunner = (args: string[], env: NodeJS.ProcessEnv) => Promise<void>

export interface RequirementWorkspaceOptions {
  root: string
  ttlMs: number
  maxBytesPerSession: number
  runner?: GitRunner
}

// The directory's "last touched" timestamp. Written as a file rather than relying on mtime:
// recursively reading a directory tree's mtime is both slow and gets disturbed by the clone's
// own writes, and reclamation adjudication has to be simple enough not to grow bugs of its own.
const TOUCH_FILE = '.touched'

// A session directory's name is the session id itself — decimal, no leading sign. The sweep
// **only recognizes this shape**, see sweepExpired.
const SESSION_DIR_NAME = /^\d+$/

// Every directory inside a workspace is 0700: both the repository source and the author's
// uploaded material may be private, and other users on the same machine shouldn't be able to
// read them.
const DIR_MODE = 0o700

// The workspace for each requirement session. **Does not reuse the harness's WorkspacePort** —
// that port is built around the lifetime of an attempt (attemptId / LaunchSpec / the container
// command, i.e. the agent), and workspace-seed.ts explicitly states "never clone". This pathway
// is the opposite: the user brings a token in, and the backend clones proactively. See design
// record §2.
@Injectable()
export class RequirementWorkspaceService {
  private readonly logger = new Logger(RequirementWorkspaceService.name)
  private readonly runGit: GitRunner

  constructor(
    @Inject(REQUIREMENT_WORKSPACE_OPTIONS)
    private readonly opts: RequirementWorkspaceOptions,
  ) {
    this.runGit =
      opts.runner ??
      (async (args, env) => {
        await run('git', args, { env })
      })
  }

  dir(sessionId: number): string {
    return join(this.opts.root, String(sessionId))
  }

  async ensure(sessionId: number): Promise<void> {
    // The order is deliberate: **first** create the session directory, lock down its
    // permissions, and write the timestamp, **then** create the subdirectories. The other way
    // around, a sweep that lands between the two mkdir calls would see a directory that has no
    // .touched yet, and delete a freshly seeded, live workspace as an orphan.
    const d = await this.ensureSessionDir(sessionId)
    await this.touch(sessionId)
    await this.ensureDir(join(d, 'repos'))
    await this.ensureDir(join(d, 'attachments'))
  }

  async cloneRepo(
    sessionId: number,
    url: string,
    branch: string,
    token: string,
    taken: readonly string[],
  ): Promise<RepoRef> {
    // First require it to be a string that "every party reads as the same string." The lexical
    // stripper reads it literally, but WHATWG will swallow leading/trailing whitespace, strip
    // tab/CR/LF wherever they occur, and treat `\` as an authority terminator (curl and git
    // don't) — the moment there's a single disagreement, the credential leaks through the
    // seam: `  https://oauth2:tok@g/x` slips past the stripper and gets let through the gate,
    // and `https:///a\oauth2:tok@g/x.git` is read differently by all three parties, with git
    // ultimately sending the token to `g` as HTTP Basic auth. Rather than chase down every one
    // of these divergent readings, we refuse any input containing whitespace, control
    // characters or backslashes outright.
    if (!isCleanUrlText(url)) {
      throw new BadRequestException(
        'Repository URL must not contain whitespace, control characters or backslashes',
      )
    }
    // Then strip the credential. **Strip first, validate second**: the url that ends up
    // refused is exactly the one most likely to still be carrying a credential, and the error
    // path must not let it leak either.
    const stripped = withoutCredentials(url)
    // After validating, we also **rebuild**: what we hand to git is never the text the user
    // typed, but a url reassembled from the parse result (see rebuildCloneUrl). That way, even
    // if another parsing divergence turns up in the future, the misread part never reaches
    // argv.
    const cleanUrl = isCloneableUrl(stripped) ? rebuildCloneUrl(stripped) : null
    if (cleanUrl === null) {
      // The error text never echoes the url back. It's also blocked at the endpoint (Task
      // 10), but this service is a reusable unit — `file://` can read another session's
      // private source under the same root, and this boundary can't be left to the caller
      // alone to guard.
      throw new BadRequestException('Only http(s) repository URLs can be cloned')
    }
    const slug = uniqueSlug(repoSlug(cleanUrl), taken)
    const base: Omit<RepoRef, 'status' | 'error'> = {
      // Random rather than `Date.now()`: the id is the only credential the frontend has for
      // deletion, and two records attached within the same millisecond would get the same id
      // — deleting either one afterward would delete whichever matches first, and the author
      // wouldn't even notice they'd deleted the wrong one.
      id: `${randomUUID()}-${slug}`,
      url: cleanUrl,
      branch,
      slug,
      clonedAt: new Date().toISOString(),
    }
    // Create repos/ ourselves first and lock down its permissions. Otherwise git will happily
    // create the whole path with the default 0755.
    const d = await this.ensureSessionDir(sessionId)
    await this.ensureDir(join(d, 'repos'))
    const dest = join(d, 'repos', slug)
    // The askpass script lands in a one-shot directory that's deleted right after use — it
    // doesn't contain the token itself (the token lives in env), but one less file left behind
    // is one less surface.
    const askpassDir = await mkdtemp(join(tmpdir(), 'rq-askpass-'))
    const askpassPath = join(askpassDir, 'askpass.sh')
    try {
      await writeFile(askpassPath, ASKPASS_SCRIPT, { mode: 0o700 })
      await this.runGit(
        cloneArgs(cleanUrl, branch, dest),
        cloneEnv(process.env, token, askpassPath),
      )
      await this.touch(sessionId)
      return { ...base, status: 'ready', error: null }
    } catch (err) {
      // A failed clone is not a **session** failure: mark this one repo and carry on with the
      // rest. The half-written directory must be cleaned up, or the model will read an
      // incomplete repository and think it's complete.
      await rm(dest, { recursive: true, force: true }).catch((rmErr) => {
        // If removal fails silently, CONTEXT.md would tell the model "FAILED, not on disk"
        // while it's actually still on disk — a lie of our own making.
        this.logger.error(
          `could not remove the half-written clone at ${dest}: ` +
            `${redactedFailureText(rmErr, token)} — CONTEXT.md will wrongly call it "not on disk"`,
        )
      })
      const message = redactedFailureText(err, token)
      this.logger.warn(`clone failed for session ${sessionId} (${slug}): ${message}`)
      return { ...base, status: 'failed', error: message }
    } finally {
      // Delete it even if clone throws: the temporary script shouldn't stay on disk overnight.
      await rm(askpassDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  async saveAttachment(
    sessionId: number,
    filename: string,
    mime: string,
    bytes: Buffer,
  ): Promise<AttachmentRef> {
    const safe = assertExactName(filename)
    if (safe === null) {
      throw new BadRequestException('Invalid attachment file name')
    }
    if (isBlockedAttachment(safe)) {
      throw new BadRequestException(
        `The AI cannot open ${safe} (binary Office format). Export it as PDF and upload that instead.`,
      )
    }
    const used = await this.usedBytes(sessionId)
    if (used + bytes.byteLength > this.opts.maxBytesPerSession) {
      throw new BadRequestException(
        `Session workspace budget exceeded (${this.opts.maxBytesPerSession} bytes). ` +
          'Remove an attachment or a repository first.',
      )
    }
    const d = await this.ensureSessionDir(sessionId)
    await this.ensureDir(join(d, 'attachments'))
    await writeFile(join(d, 'attachments', safe), bytes)
    await this.touch(sessionId)
    return {
      // See cloneRepo: two attachments within the same millisecond must not get the same id.
      id: `${randomUUID()}-${safe}`,
      filename: safe,
      size: bytes.byteLength,
      mime,
      uploadedAt: new Date().toISOString(),
    }
  }

  // Deletion is idempotent, and something that can't be removed doesn't throw — but it still
  // only recognizes clean names: a sanitized-down name points to **a different** file, and
  // deleting by it deletes the wrong thing.
  async removeRepo(sessionId: number, slug: string): Promise<void> {
    const safe = assertExactName(slug)
    if (safe === null) return
    await rm(join(this.dir(sessionId), 'repos', safe), { recursive: true, force: true })
    await this.touch(sessionId)
  }

  async removeAttachment(sessionId: number, filename: string): Promise<void> {
    const safe = assertExactName(filename)
    if (safe === null) return
    await rm(join(this.dir(sessionId), 'attachments', safe), { force: true })
    await this.touch(sessionId)
  }

  async writeContext(
    sessionId: number,
    repos: RepoRef[],
    attachments: AttachmentRef[],
  ): Promise<void> {
    const d = await this.ensureSessionDir(sessionId)
    await writeFile(join(d, 'CONTEXT.md'), renderContextMd(repos, attachments))
  }

  async usedBytes(sessionId: number): Promise<number> {
    return this.sizeOf(this.dir(sessionId))
  }

  // Whether it's still on disk. **The disk is authoritative**: TTL reclamation only deletes
  // directories and never touches the database, so only the filesystem can answer "is this
  // session's workspace gone?" accurately.
  async exists(sessionId: number): Promise<boolean> {
    return stat(this.dir(sessionId))
      .then(() => true)
      .catch(() => false)
  }

  // For the frontend to display "when this expires." A derived value, not a second source of
  // truth — TTL adjudication always defers to the .touched file on disk.
  expiresAtFrom(seededAtIso: string): string {
    return new Date(Date.parse(seededAtIso) + this.opts.ttlMs).toISOString()
  }

  async destroy(sessionId: number): Promise<void> {
    await rm(this.dir(sessionId), { recursive: true, force: true })
  }

  // Reclaim session directories past their TTL. Returns how many were deleted — reclamation
  // must be **reportable**, not a silent leak.
  async sweepExpired(nowMs: number): Promise<number> {
    let entries: string[]
    try {
      entries = await readdir(this.opts.root)
    } catch {
      // The root directory hasn't been created yet (first startup) or was deleted by hand:
      // this isn't an error, and it definitely shouldn't make the timer blow up every time.
      return 0
    }
    let removed = 0
    for (const name of entries) {
      // **Only reclaim what we created ourselves.** root is a path handed to us by operators
      // (ensureRoot already notes "we don't own it"), and there could easily be other things
      // sitting under it — one misconfiguration (pointing it at some existing data directory)
      // would let this hourly, unsupervised timer rm -rf operators' backups, snapshots, or
      // README along with everything else, silently and irreversibly.
      // So: skip anything whose name isn't shaped like a session id, and skip anything that
      // isn't a directory (lstat doesn't follow symlinks — following one would mean deleting
      // our way out of the workspace along a link).
      if (!SESSION_DIR_NAME.test(name)) continue
      const full = join(this.opts.root, name)
      const st = await lstat(full).catch(() => null)
      if (!st?.isDirectory()) continue
      const touched = (await readFile(join(full, TOUCH_FILE), 'utf8').catch(() => '')).trim()
      // Treat a missing .touched as expired — the right default for an orphan — but it can't
      // be the **only** signal: there's a brief window in ensure() between creating the
      // directory and writing .touched, and hitting that window would delete a freshly
      // seeded, live workspace. So we fall back to the directory's own timestamp, taking
      // whichever of birthtime / mtime is **newer** (better to keep it one extra round than
      // to delete it wrongly).
      //
      // The criterion is "the timestamp can't be parsed", not "what was read is empty":
      // touch() is a non-atomic writeFile, and a sweep that reads in the middle of a write
      // would get a truncated timestamp (`2026-08-03T0`) — not empty, but just as
      // uninformative.
      const lastTouched = Number.isNaN(Date.parse(touched))
        ? await this.dirTimestamp(full)
        : touched
      if (!isExpired(lastTouched, nowMs, this.opts.ttlMs)) continue
      try {
        await rm(full, { recursive: true, force: true })
        removed++
      } catch (err) {
        // One entry that can't be removed (EACCES/EBUSY) shouldn't take down the whole
        // sweep, and definitely shouldn't throw an unhandled rejection at the interval
        // callback — that's the exact same kind of blow-up the "root directory doesn't
        // exist" branch is guarding against.
        this.logger.warn(`could not reclaim ${full}: ${String(err)}`)
      }
    }
    // We deliberately **don't log** here: the caller (RequirementModule's timer) already
    // reports the same thing, and two identical "reclaimed N" lines would only make it look
    // like the sweep ran twice. Reporting happens through the return value.
    return removed
  }

  // Renewal. Public, because the TTL's semantics are "unused for this long", not "created this
  // long ago": one interrogation spans several rounds and often several days, and reclaiming
  // purely by creation time would pull the floor out from under a session midway through. The
  // paths that write to disk touch it themselves; the remaining path — handing the directory
  // to the model — is known only to the session service, see
  // RequirementSessionService.workspaceDirFor.
  async touch(sessionId: number): Promise<void> {
    try {
      await writeFile(join(this.dir(sessionId), TOUCH_FILE), new Date().toISOString())
    } catch (err) {
      // If the directory is gone, there's nothing left to renew. **This isn't an error**:
      // after a workspace has been reclaimed by TTL, removing a repo/attachment still ends up
      // here — rm(force) is already a no-op for a path that doesn't exist, but the renewal
      // right after it would throw ENOENT, turning a perfectly reasonable "delete this record
      // I can no longer get back" into a bare 500, complete with the server's absolute path
      // written into the log. Renewal is incidental to this call, not its purpose. Other IO
      // errors are still rethrown.
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
    }
  }

  // The fallback age for when there's no .touched. birthtime is 0 on some filesystems, so it
  // falls back to mtime.
  private async dirTimestamp(path: string): Promise<string> {
    const st = await lstat(path).catch(() => null)
    const ms = st ? Math.max(st.birthtimeMs, st.mtimeMs) : 0
    return ms > 0 ? new Date(ms).toISOString() : 'invalid'
  }

  private async ensureDir(path: string): Promise<void> {
    // mode is passed to mkdir rather than chmod'd only afterward: umask can only **clear**
    // bits, and 0700 has no group/other bits left to clear, so the directory is 0700 from the
    // moment it's born, with no 0775 window. chmod covers the case where the directory
    // already exists.
    await mkdir(path, { recursive: true, mode: DIR_MODE })
    await chmod(path, DIR_MODE)
  }

  // root is a path handed to us by operators, and **we don't own it**. So we only mkdir it,
  // never chmod it: when the directory already exists, mkdir(recursive) is a no-op and its
  // existing permissions are left exactly as they were — a directory that might be shared with
  // other things shouldn't get quietly narrowed to 0700 just because this service happened to
  // start up once. Only a root we create ourselves is born with 0700 (mode is passed to mkdir;
  // umask can only clear bits, and there are no group/other bits left in 0700 for it to clear).
  // Content protection doesn't rely on root: it relies on every 0700 session directory
  // beneath it.
  private async ensureRoot(): Promise<void> {
    await mkdir(this.opts.root, { recursive: true, mode: DIR_MODE })
  }

  // The single entry point for the session directory. Every path that writes to disk goes
  // through it — chmod'ing only inside ensure() wouldn't be enough: saveAttachment /
  // writeContext / cloneRepo can each be the first one to touch the disk, and mkdir's default
  // permissions under this machine's umask (0002) are 0775 — source and uploaded material
  // readable by the whole group and the whole machine.
  private async ensureSessionDir(sessionId: number): Promise<string> {
    await this.ensureRoot()
    const d = this.dir(sessionId)
    await this.ensureDir(d)
    return d
  }

  private async sizeOf(path: string): Promise<number> {
    let entries: Dirent[]
    try {
      // withFileTypes's type determination doesn't follow symlinks — that's exactly the
      // point. Recursing with stat + isDirectory() would follow any symlink inside a cloned
      // repository straight out of the workspace (`ln -s / x` is the entire filesystem), and
      // this function runs on **every single upload**: it could stall an upload to death, and
      // inflate the budget enough to refuse legitimate attachments.
      entries = await readdir(path, { withFileTypes: true })
    } catch {
      return 0
    }
    let total = 0
    for (const entry of entries) {
      const child = join(path, entry.name)
      if (entry.isDirectory()) {
        total += await this.sizeOf(child)
      } else if (entry.isFile()) {
        // lstat, not stat: a regular file can never also be a link, but measurement only ever
        // uses the non-following call.
        const st = await lstat(child).catch(() => null)
        total += st?.size ?? 0
      }
      // Symlinks, sockets, fifos, devices: none of them are counted. The disk space they
      // occupy themselves is negligible, and following them would mean crossing a boundary.
    }
    return total
  }
}

// "A name that was already clean" → itself; otherwise null. **We don't accept a name we had to
// rescue**: safeAttachmentName would sanitize `../../etc/x` down to `x`, and silently
// rewriting a traversal path into a different name before storing/deleting it is worse than
// refusing it outright — when storing, the author would think they stored the thing they gave
// us; when deleting, we'd delete **a different** file. All three path-joining sites (storing
// an attachment, deleting a repo, deleting an attachment) share this one check, so we don't end
// up patching one and missing the other two someday.
function assertExactName(raw: string): string | null {
  const safe = safeAttachmentName(raw)
  return safe && safe === raw ? safe : null
}

// Free-form failure text → a message safe to persist, return to the frontend, and log. The
// **single** exit point: every piece of free-form text in cloneRepo (git's own, and the
// cleanup rm's) goes out through here, so there's no path we forgot to redact.
// execFile's failures usually fold stderr into message, but that isn't guaranteed; the case
// where stderr comes separately also needs to be captured.
function redactedFailureText(err: unknown, token: string): string {
  const message = errorMessage(err)
  const stderr =
    typeof (err as { stderr?: unknown })?.stderr === 'string'
      ? (err as { stderr: string }).stderr
      : ''
  const combined = stderr && !message.includes(stderr) ? `${message}\n${stderr}` : message
  return redactToken(combined.trim(), token)
}
