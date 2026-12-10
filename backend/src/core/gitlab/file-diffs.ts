// A merge request's change as text, file by file, and cut at a budget. Shared by the two readers
// that hand a diff to an agent: station 4's send-back (`harness/station4/approval/translation-agent.ts`)
// and station 6's input set (`core/docs/station6/ticket-material.ts`). Each keeps its own header and
// its own cut note, because the two readers are told different things; what they share is how a
// file becomes text and where a budget cuts it.

// One changed file as the forge reports it: both paths and the unified-diff hunks. The forge leaves
// the hunks out of a file it will not render and says so with one of the two flags.
export interface FileDiffLike {
  oldPath: string
  newPath: string
  diff: string
  tooLarge?: boolean
  collapsed?: boolean
}

export interface FileDiffFormat {
  // The line or lines naming the file, ending with a newline.
  header: (file: FileDiffLike) => string
  // What a file with no hunks stands for, or `null` to render its empty body as it is.
  emptyNote: (file: FileDiffLike) => string | null
}

// Every file as one text part. A body always ends with a newline, so parts join without merging two
// files' lines.
export function fileDiffParts(files: readonly FileDiffLike[], format: FileDiffFormat): string[] {
  return files.map((file) => {
    const note = file.diff === '' ? format.emptyNote(file) : null
    const body = note ?? (file.diff.endsWith('\n') ? file.diff : `${file.diff}\n`)
    return `${format.header(file)}${body}`
  })
}

export interface CutDiff {
  // The parts joined and, when they run past the budget, cut at it.
  text: string
  // The length of the whole, uncut text.
  whole: number
  // Whether the text was cut.
  cut: boolean
  // How many files fit whole before the cut.
  shownWhole: number
}

export function cutDiffParts(parts: readonly string[], budget: number): CutDiff {
  const whole = parts.join('')
  if (whole.length <= budget) {
    return { text: whole, whole: whole.length, cut: false, shownWhole: parts.length }
  }
  let shownWhole = 0
  let length = 0
  for (const part of parts) {
    if (length + part.length > budget) break
    length += part.length
    shownWhole += 1
  }
  return { text: whole.slice(0, budget), whole: whole.length, cut: true, shownWhole }
}
