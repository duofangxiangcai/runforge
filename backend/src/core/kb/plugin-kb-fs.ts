import { promises as fsp } from 'node:fs'
import type { Dirent, Stats } from 'node:fs'
import { join } from 'node:path'

// The filesystem port the plugin-KB reader depends on — injectable so the reader unit-tests with an
// in-memory fake (no disk), while production uses NodeKbFileSystem. Absolute paths throughout.
export interface PluginKbFileSystem {
  // Every *.md under `root` (recursive), skipping any directory whose name is in `excludeDirs`.
  // A missing `root` yields [] (a KB may not have every content root, e.g. no topics/).
  listMarkdown(root: string, excludeDirs: string[]): Promise<string[]>
  readText(absPath: string): Promise<string>
  mtimeMs(absPath: string): Promise<number>
}

// The result of `op`, or null when what it reads does not exist (ENOENT). Every other error
// propagates: a transient disk or mount error that reads as "no documents here" is how live
// documents get tombstoned (see `listMarkdown`).
async function unlessMissing<T>(op: () => Promise<T>): Promise<T | null> {
  try {
    return await op()
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null
    }
    throw err
  }
}

// What a symlink points at, or null when it points at nothing. Only a broken link is null: every
// other stat error propagates for the same reason readdir's does below.
function resolveLinkKind(path: string): Promise<Stats | null> {
  return unlessMissing(() => fsp.stat(path))
}

export class NodeKbFileSystem implements PluginKbFileSystem {
  async listMarkdown(root: string, excludeDirs: string[]): Promise<string[]> {
    const exclude = new Set(excludeDirs)
    const out: string[] = []
    // Every directory this walk has already entered, by real path. A KB that shares content through
    // a symlinked directory can link back into its own tree (or into a tree that links back), and
    // without this the walk never terminates. Keyed on the real path because that is the only name
    // two different links to the same directory agree on.
    const visited = new Set<string>()
    const walk = async (dir: string): Promise<void> => {
      // A cycle is not an error, it is the same directory reached twice — the second visit has
      // nothing new to contribute, so it is simply not made.
      const real = await unlessMissing(() => fsp.realpath(dir))
      if (real === null || visited.has(real)) {
        return
      }
      visited.add(real)
      const entries: Dirent[] | null = await unlessMissing(() =>
        fsp.readdir(dir, { withFileTypes: true }),
      )
      // Only a genuinely missing directory (ENOENT, e.g. absent content root) is silently "nothing" —
      // that's this method's documented contract. Any OTHER error (EACCES, EIO, ESTALE, ENOTCONN — a
      // transient disk/network hiccup) must propagate instead of being swallowed here: a swallowed
      // error makes collect() return [], indistinguishable from "this KB legitimately has no files,"
      // and the ingestor's full-pull tombstone derivation then deletes every live document at this
      // source. (2026-07-20 incident: a stale-mount hiccup right after a host reboot silently
      // tombstoned 229 live pk documents this way.)
      if (entries === null) {
        return
      }
      for (const entry of entries) {
        const full = join(dir, entry.name)
        // A symlink is NEITHER isDirectory() nor isFile(), so both branches below used to miss it
        // and the entry was dropped with no diagnostic. That is the 2026-07-20 hazard again from
        // the other side: a content root that starts serving its documents through a symlinked
        // directory looks to the ingestor like a root that lost them, and its full-pull tombstone
        // derivation deletes every one. `stat` follows the link and answers what it points AT.
        const kind = entry.isSymbolicLink() ? await resolveLinkKind(full) : entry
        if (kind === null) {
          // A dangling link points at nothing, and nothing is neither a document nor an error.
          continue
        }
        if (kind.isDirectory()) {
          if (!exclude.has(entry.name)) {
            await walk(full)
          }
        } else if (kind.isFile() && entry.name.endsWith('.md')) {
          out.push(full)
        }
      }
    }
    await walk(root)
    return out
  }

  async readText(absPath: string): Promise<string> {
    return fsp.readFile(absPath, 'utf8')
  }

  async mtimeMs(absPath: string): Promise<number> {
    return (await fsp.stat(absPath)).mtimeMs
  }
}
