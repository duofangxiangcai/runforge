// Test-only helper for suites that read a table out of a committed Markdown file (the vendored agentkit
// variant registry, its sync log, UPSTREAM-ONLY.md).
//
// The table is found by a cell of its header row, not as "the first table in the file": a table
// added above it would otherwise be read in its place, and the suite would go on asserting against
// the wrong rows. Cells are split on ` | ` (a pipe with a space on both sides), the separator the
// tables in this repository use, so a pipe written inside a cell without the spaces stays in it.

export interface MarkdownTable {
  header: string[]
  rows: string[][]
}

const cellsOf = (line: string): string[] =>
  line
    .trim()
    .replace(/^\|\s*|\s*\|$/g, '')
    .split(' | ')
    .map((cell) => cell.trim())

/**
 * The table in `text` whose header row has a cell named `column`: its header and its body rows (the
 * separator row skipped), each as trimmed cells. No such header: an empty table, never another one.
 */
export function markdownTable(
  text: string,
  column: string,
  opts: { dropBackticks?: boolean } = {},
): MarkdownTable {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((line) => line.startsWith('|') && cellsOf(line).includes(column))
  if (start === -1) return { header: [], rows: [] }
  const block: string[] = []
  for (let i = start; i < lines.length && lines[i].startsWith('|'); i += 1) block.push(lines[i])
  const clean = (cells: string[]) =>
    opts.dropBackticks ? cells.map((cell) => cell.replace(/`/g, '')) : cells
  const [header, , ...body] = block
  return { header: clean(cellsOf(header)), rows: body.map((line) => clean(cellsOf(line))) }
}
