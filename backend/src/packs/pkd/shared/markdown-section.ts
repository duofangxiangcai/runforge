/**
 * The lines below the heading at `start` up to the next heading of `level` or a higher level. A
 * heading inside a fenced example (the station-0 guide shows `# SPEC-<AREA>-<n>` in one) is the
 * example's text, not the end of the section.
 */
function linesUnder(lines: readonly string[], start: number, level: number): string[] {
  const rest = lines.slice(start + 1)
  let fenced = false
  const end = rest.findIndex((line) => {
    if (line.startsWith('```')) fenced = !fenced
    const m = /^(#+)[ \t]/.exec(line)
    return !fenced && m !== null && m[1].length <= level
  })
  return end === -1 ? rest : rest.slice(0, end)
}

const levelOf = (heading: string): number => /^(#+)/.exec(heading)?.[1].length ?? 0

/**
 * The section of a markdown text under `heading`: from the first line that starts with it to the
 * next heading of the same or a higher level, trimmed; `null` when the text has no such line. A
 * prefix, so `### Specs` finds the guide's "### Specs: `*.md`".
 */
export function markdownSection(text: string, heading: string): string | null {
  const lines = text.split('\n')
  const start = lines.findIndex((line) => line.startsWith(heading))
  if (start === -1) return null
  return [lines[start], ...linesUnder(lines, start, levelOf(heading))].join('\n').trim()
}

// A heading line as `markdownSectionBody` compares it: one space after the hashes, no trailing
// blanks or carriage return, lower case. The title stands on the heading's own line.
const normalHeading = (line: string): string =>
  trimEndBlanks(line.replace(/^(#+)[ \t]+/, '$1 ')).toLowerCase()

/**
 * Drops trailing spaces, tabs and carriage returns: what `.replace(/[ \t\r]+$/, '')` did, as an
 * index scan, because that regex is quadratic on a long blank run mid-line (agent-written files).
 */
function trimEndBlanks(line: string): string {
  let end = line.length
  while (end > 0 && ' \t\r'.includes(line[end - 1])) end--
  return line.slice(0, end)
}

/**
 * The body of the section an agent-written file heads with exactly `heading` (`## Sources`), without
 * the heading line, trimmed; `null` when no line is that heading. Case and blanks around the title
 * do not matter: the agent writes the heading, the harness only reads it.
 */
export function markdownSectionBody(text: string, heading: string): string | null {
  const lines = text.split('\n')
  const wanted = normalHeading(heading)
  const start = lines.findIndex((line) => normalHeading(line) === wanted)
  if (start === -1) return null
  return linesUnder(lines, start, levelOf(heading)).join('\n').trim()
}
