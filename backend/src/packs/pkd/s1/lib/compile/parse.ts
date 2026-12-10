import type { WorkspaceFile } from '../../../shared/spec/artifact-set'
// The heading and `Version:` lines read the way station 0 reads a spec's: one definition each.
import { firstHeadingLine, VERSION_LINE } from '../../../shared/spec/parse'
import { EMPTY_PLAN, type PlanArtifact, type SanityQuestion } from './plan-artifact'

const PLAN_HEADING = /^#[ \t]+PLAN-(\S+)[ \t\r]*$/m

// The title has to stand on the heading line itself, as in `firstHeadingLine`: `\s` would read an empty
// `##` and the next line as one heading.
const SECTION = (title: string): RegExp =>
  new RegExp(`^##[ \\t]+${title}[ \\t\\r]*$([\\s\\S]*?)(?=^##\\s|(?![\\s\\S]))`, 'm')

const sectionOf = (content: string, title: string): string => {
  const match = SECTION(title).exec(content)
  return match ? match[1].trim() : ''
}

// A markdown table row, minus the leading and trailing pipes. The header and the delimiter row are
// dropped by the caller rather than by a cleverer regex, so a malformed delimiter shows up as a row
// with the wrong cell contents instead of silently vanishing.
const rowsOf = (section: string): string[][] =>
  section
    .split('\n')
    .filter((line) => line.trim().startsWith('|'))
    .map((line) =>
      line
        .trim()
        .replace(/^\|/, '')
        .replace(/\|$/, '')
        .split('|')
        .map((cell) => cell.trim()),
    )

const isDelimiterRow = (cells: string[]): boolean => cells.every((c) => /^:?-+:?$/.test(c))

// The option rows of the `Considered options` table. The header is the row right above the
// delimiter row, so everything up to and including the delimiter goes: a stray row ahead of the
// header then goes with it, rather than the header surviving as an option whose columns are all
// shifted by one. With no delimiter row at all the first row is taken for the header, as before,
// so a malformed delimiter still shows up as a row with the wrong cell contents.
const optionRowsOf = (rows: string[][]): string[][] => {
  const delimiter = rows.findIndex(isDelimiterRow)
  const body = delimiter === -1 ? rows.slice(1) : rows.slice(delimiter + 1)
  return body.filter((cells) => !isDelimiterRow(cells))
}

// `[ \t]*`, not `\s*`: `\s` matches `\n`, and with a global/multiline exec the engine is free to walk
// off the end of a line whose verdict or prose is missing and pick up the next line's text instead —
// measured, a bare "- Fulfills every spec:" line used to parse as `verdict: '-', prose: '<next
// question's line>'` rather than failing to match at all. Confining each `*` to its own line is what
// lets a truly empty verdict/prose fail the match, which is what makes `answered` a real oracle.
// The patterns capture the rest of the line from its first non-blank character; `sanityParts` splits it
// into the verdict (its first token) and the prose, whose optional `—`/`-` separator `PROSE_LEAD`
// strips. Splitting in code keeps the engine from several ways to divide one run of characters
// between `(\S+)` and `(.*)`, which is what made the patterns backtrack.
// `Fulfill?s` takes both spellings of the guide's word, `Fulfills` and the British `Fulfils`; the
// singular `Fulfill` is no form the guide or a plan uses.
const SANITY_PREFIXES: ReadonlyArray<[SanityQuestion, RegExp]> = [
  ['fulfills-every-spec', /^-[ \t]*Fulfill?s every spec:[ \t]*(\S.*)$/im],
  ['follows-conventions', /^-[ \t]*Follows established conventions:[ \t]*(\S.*)$/im],
  ['benefits-justify-cost', /^-[ \t]*Benefits justify the cost:[ \t]*(\S.*)$/im],
]

// Blanks, then at most one `—`/`-`, at the start of a sanity line's rest: anchored, so linear.
const PROSE_LEAD = /^[ \t]*[—-]?/

// The verdict (first token) and the prose (the rest, without its lead separator) of a captured line.
const sanityParts = (tail: string | undefined): { verdict: string; prose: string } => {
  if (tail === undefined) return { verdict: '', prose: '' }
  const cut = tail.search(/\s/)
  if (cut === -1) return { verdict: tail, prose: '' }
  return { verdict: tail.slice(0, cut), prose: tail.slice(cut).replace(PROSE_LEAD, '').trim() }
}

const LABELLED = (label: string): RegExp => new RegExp(`^${label}:[ \\t]*(.+)$`, 'm')

// A file declares itself a plan by its first heading, exactly as a station-0 spec declares itself by
// its spec id (station0/compile/parse.ts's `isSpecFile`). Mirrors that idiom: test the captured FIRST
// heading rather than `PLAN_HEADING.test(f.content)` — the latter matches a `# PLAN-…` line anywhere
// in the file, so a fenced example deep in some unrelated `.md` becomes a candidate too, and which one
// wins is then a question of walk order. Location narrows nothing either way: the compiler does not
// dictate the workspace layout.
const isPlanFile = (f: WorkspaceFile): boolean => {
  if (!f.path.endsWith('.md')) return false
  const heading = firstHeadingLine(f.content)
  return heading !== null && PLAN_HEADING.test(heading.line)
}

/**
 * The one file of `files` that declares itself the plan, the same one `parsePlan` reads, or
 * `undefined`. For a reader that needs the file as written rather than parsed: a fix round hands
 * the judged plan on to the attempt that revises it (`attempt-collector.service.ts`).
 */
export function planFileOf(files: readonly WorkspaceFile[]): WorkspaceFile | undefined {
  return files.find(isPlanFile)
}

/** Every file of `files` that declares itself a plan, with the work order it declares. */
export function planDeclarationsOf(
  files: readonly WorkspaceFile[],
): { path: string; workOrder: string }[] {
  return files.filter(isPlanFile).flatMap((f) => {
    const heading = PLAN_HEADING.exec(f.content)
    return heading === null ? [] : [{ path: f.path, workOrder: heading[1] }]
  })
}

export function parsePlan(files: readonly WorkspaceFile[]): PlanArtifact {
  const planFile = files.find(isPlanFile)
  if (!planFile) return { ...EMPTY_PLAN }

  const heading = PLAN_HEADING.exec(planFile.content)
  const version = VERSION_LINE.exec(planFile.content)

  const content = planFile.content
  const optionRows = optionRowsOf(rowsOf(sectionOf(content, 'Considered options')))

  const decision = sectionOf(content, 'Decision outcome')
  const sanitySection = sectionOf(content, 'Sanity check')
  const strategySection = sectionOf(content, 'Implementation strategy')

  return {
    declared: true,
    workOrder: heading ? heading[1] : null,
    version: version ? Number(version[1]) : null,
    options: optionRows.map((cells) => ({
      name: cells[0] ?? '',
      complexity: cells[1] ?? '',
      performance: cells[2] ?? '',
      changeCost: cells[3] ?? '',
      learnability: cells[4] ?? '',
    })),
    chosen: LABELLED('Chosen').exec(decision)?.[1]?.trim() ?? null,
    because: LABELLED('Because').exec(decision)?.[1]?.trim() ?? '',
    sanity: SANITY_PREFIXES.map(([question, pattern]) => {
      const hit = pattern.exec(sanitySection)
      return {
        question,
        answered: hit !== null,
        ...sanityParts(hit?.[1]),
      }
    }),
    strategy: {
      name: LABELLED('Strategy').exec(strategySection)?.[1]?.trim() ?? null,
      source: LABELLED('Source').exec(strategySection)?.[1]?.trim() ?? null,
    },
    moduleCut: sectionOf(content, 'Module cut'),
    openFacts: sectionOf(content, 'Open facts')
      .split('\n')
      .map((line) => line.replace(/^-\s*/, '').trim())
      .filter((line) => line.length > 0),
  }
}
