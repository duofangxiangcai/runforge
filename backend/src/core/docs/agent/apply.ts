import type { ChangeSet } from './change-set'
import type { WorkspaceFilesPort } from './workspace-files'

// The change set into files in the chain's workspace. Everything downstream is computed from what
// this leaves behind: `material()` diffs the tree, `parseUnifiedDiff` reads that patch, the class
// decision forces on what it finds and the draft id hashes it. So this function writes what the
// pieces say and invents nothing, and where it cannot, it raises rather than writing an
// approximation: a page the agent could not change is a refusal somebody sees, while a page it
// changed differently is a draft that looks authored.

export class ChangeSetApplyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ChangeSetApplyError'
  }
}

export interface AppliedChange {
  path: string
  kind: 'written' | 'deleted'
}

/**
 * Applies every piece, in the order the change set names them, and reports what landed.
 *
 * Sequential rather than concurrent, and that is the contract rather than an implementation detail:
 * two pieces may name one page, and a concurrent apply would settle them by whichever write
 * finished last.
 */
export async function applyChangeSet(
  root: string,
  // The PIECES and not the whole change set: the notes beside them are something the agent said, not
  // something to apply, and a step that took them would be a step that could act on them.
  set: Pick<ChangeSet, 'pieces'>,
  files: WorkspaceFilesPort,
): Promise<AppliedChange[]> {
  const applied: AppliedChange[] = []

  for (const piece of set.pieces) {
    if (piece.kind === 'write') {
      await files.write(root, piece.path, piece.content)
      applied.push({ path: piece.path, kind: 'written' })
      continue
    }

    const held = await files.read(root, piece.path)
    if (held === null) {
      throw new ChangeSetApplyError(
        `the removal names "${piece.path}", which this workspace does not hold`,
      )
    }

    const lines = held.split('\n')
    for (const line of piece.lines) {
      // The FIRST occurrence of each named line, never every match. An empty line and a table rule
      // appear many times in one page, and dropping every match would delete text the user was
      // never shown in the ramifications report. A page that repeats a line has to name it twice.
      const at = lines.indexOf(line)
      if (at === -1) {
        throw new ChangeSetApplyError(
          `the removal of "${piece.path}" names a line the page does not carry: ` +
            JSON.stringify(line),
        )
      }
      lines.splice(at, 1)
    }

    const left = lines.join('\n')
    // A page whose every line the removal took is a page that is gone. Leaving an empty file behind
    // would put a page with no content in the wiki, and the diff would report a modification where
    // the person was told about a removal.
    if (left.trim() === '') {
      await files.remove(root, piece.path)
      applied.push({ path: piece.path, kind: 'deleted' })
      continue
    }

    await files.write(root, piece.path, left)
    applied.push({ path: piece.path, kind: 'written' })
  }

  return applied
}
