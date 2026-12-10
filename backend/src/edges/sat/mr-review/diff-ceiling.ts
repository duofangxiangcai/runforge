import type { ChangedFile } from './review-shape'

// Diff-ceiling guard, pure (DESIGN-0004 §oversized diffs skipped/truncated + logged — not silent).
// A runaway diff would blow the model budget, so the worker bounds it before composing: a diff over a
// hard ceiling is **skipped** (too large to review meaningfully); a diff over a soft ceiling is
// **truncated** to the soft limit (a partial review with a logged note). The result always carries a
// human-readable `reason` so the skip/truncation is visible in the audit, never silent.

export interface DiffCeiling {
  // Total diff chars above which we refuse to review at all.
  hardChars: number
  // Total diff chars above which we truncate (keep the first files up to this budget).
  softChars: number
}

export const DEFAULT_CEILING: DiffCeiling = { hardChars: 200_000, softChars: 40_000 }

export type DiffOutcome =
  | { kind: 'ok'; files: ChangedFile[]; reason?: undefined }
  | { kind: 'truncated'; files: ChangedFile[]; reason: string }
  | { kind: 'skipped'; files: []; reason: string }

function totalChars(files: ChangedFile[]): number {
  return files.reduce((sum, f) => sum + f.diff.length, 0)
}

// Bound the changed-file set to the ceiling. Files are kept whole and in order until the soft budget is
// reached, so a citation always points at a complete hunk (never a half-truncated line).
export function guardDiff(
  files: ChangedFile[],
  ceiling: DiffCeiling = DEFAULT_CEILING,
): DiffOutcome {
  const total = totalChars(files)
  if (total > ceiling.hardChars) {
    return {
      kind: 'skipped',
      files: [],
      reason: `diff ${total} chars over hard ceiling ${ceiling.hardChars} — skipped`,
    }
  }
  if (total <= ceiling.softChars) {
    return { kind: 'ok', files }
  }

  const kept: ChangedFile[] = []
  let used = 0
  for (const file of files) {
    if (used + file.diff.length > ceiling.softChars && kept.length > 0) {
      break
    }
    kept.push(file)
    used += file.diff.length
  }
  return {
    kind: 'truncated',
    files: kept,
    reason: `diff ${total} chars over soft ceiling ${ceiling.softChars} — reviewed ${kept.length}/${files.length} files`,
  }
}
