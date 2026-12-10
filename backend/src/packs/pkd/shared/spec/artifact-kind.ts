import type { WorkspaceFile } from './artifact-set'

/**
 * Which of station 0's five artifacts a workspace file is, or `null` when it is none of them.
 *
 * This is the one definition of "a station-0 artifact file", and two things read it: `compile`
 * (parse.ts), which sorts the attempt's files into the artifact set, and the station's `artifacts`
 * gate (`runner/artifact-paths-gate.ts`), which refuses an attempt whose commits touch any path this
 * function does not accept. Keeping both on one predicate is the point: the gate's allowlist is
 * exactly the set of files the compiler reads, so it can neither admit a file the station has no
 * reason to write nor refuse one the compiler needs.
 *
 * The shapes are the design record's workspace format table
 * (docs/superpowers/specs/2026-09-08-station-0-four-artifacts-design.md):
 *
 * - a spec is any `*.md` whose first heading is a spec ID,
 * - acceptance criteria are any `*.feature`,
 * - the use-case list, the edge-case list and the reviewer notes are `use-cases.md`,
 *   `edge-cases.md` and `reviewer-notes.md`, matched on basename.
 *
 * Location never narrows the set: the compiler does not dictate where in the workspace the agent puts
 * its files. A file is a spec by its heading, so a Markdown file that does not open with a spec ID
 * (a README, an agent instruction file, a ticket copy under `.harness/`) is not an artifact.
 */
export type ArtifactKind =
  | 'spec'
  | 'acceptance'
  | 'use-case-list'
  | 'edge-case-list'
  | 'reviewer-notes'

// Exported: station 1 has to recognise the same shape in two unrelated places (a strategy source
// that is only a spec id, and a spec id about to become a filesystem path segment), and a copy of
// this pattern in each spot is a copy that can drift from this one without anything noticing.
export const SPEC_ID = /^SPEC-[A-Z0-9]+-\d+$/
/** A level-1 heading line: `#`, at least one blank (space or tab), then the heading text. */
export interface HeadingLine {
  /** The line as written, without its line break. */
  line: string
  /** The heading text, trimmed; empty for a heading of blanks only. */
  text: string
  /** Where the line starts in the content. */
  index: number
  /** Just past the line, before its line break. */
  end: number
}

// The line breaks a `$` in multiline mode stops at, so a heading's text never runs onto the next
// line (`\s` would, and take the next line as the text of an empty `#`).
const LINE_BREAKS = new Set(['\n', '\r', '\u2028', '\u2029'])

/**
 * The first level-1 heading line of `content`, or `null`. Station 1's plan reads its first heading
 * with it too (through parse.ts's re-export). Scanned line by line rather than matched with a
 * regex: the regex had to keep the blanks around the text out of it, and every form of that
 * re-scanned the runs of blanks inside a long line.
 */
export function firstHeadingLine(content: string): HeadingLine | null {
  let index = 0
  while (index <= content.length) {
    let end = index
    while (end < content.length && !LINE_BREAKS.has(content[end])) end++
    const line = content.slice(index, end)
    // A `#` and a single blank is no heading: the text, or a blank of its own, has to follow.
    if ((line.startsWith('# ') || line.startsWith('#\t')) && line.length > 2) {
      return { line, text: line.slice(1).trim(), index, end }
    }
    index = end + 1
  }
  return null
}

const LIST_FILES = new Map<string, ArtifactKind>([
  ['use-cases.md', 'use-case-list'],
  ['edge-cases.md', 'edge-case-list'],
  ['reviewer-notes.md', 'reviewer-notes'],
])

const basename = (path: string): string => path.split('/').pop() ?? path

/**
 * The spec ID a file's first heading declares, with the offset just past that heading line, or
 * `null` when the first heading is no spec ID. The one test of "this file declares a spec": the
 * kind below and `parseSpec` (parse.ts) both read it, so the filter and the parser cannot drift.
 */
export function specHeadingOf(content: string): { id: string; end: number } | null {
  const heading = firstHeadingLine(content)
  if (heading === null) return null
  return SPEC_ID.test(heading.text) ? { id: heading.text, end: heading.end } : null
}

export function artifactKindOf(file: WorkspaceFile): ArtifactKind | null {
  if (file.path.endsWith('.feature')) return 'acceptance'
  const list = LIST_FILES.get(basename(file.path))
  if (list !== undefined) return list
  // It has to be the heading and not merely "a .md that is none of the three lists". Once location
  // stops narrowing the set, that broader rule makes every other markdown file in the repository a
  // spec candidate, and one README.md is then enough to fail every round of every repository as
  // `unparseable-spec`.
  //
  // What this leaves `unparseable-spec` meaning is narrower and more useful than before: the file
  // declared itself a spec and is malformed anyway, a bad ID or no `Version:` line. A markdown file
  // that never claimed to be a spec is simply not one.
  if (!file.path.endsWith('.md')) return null
  return specHeadingOf(file.content) === null ? null : 'spec'
}
