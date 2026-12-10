// Server-side gate for ticket attachments. The frontend enforces the same limits for fast feedback,
// but this is the one that counts: a client check is advice, not a boundary. Pure and dependency-free
// so the boundaries are cheap to pin down in tests.

export const MAX_FILE_BYTES = 10 * 1024 * 1024
export const MAX_FILES = 5

export interface UploadCandidate {
  fileName: string
  size: number
}

// Executables and script wrappers. A ticket attachment is evidence (a screenshot, a log, a spec), so
// nothing here has a legitimate use, and an attachment is a file the other side is invited to open.
// This is a blocklist, not an allowlist: the field is deliberately open to arbitrary document types.
// Exported so the frontend mirror's crosscheck (contractMirrors.crosscheck.spec.ts) compares the list.
export const BLOCKED_EXTENSIONS = [
  'exe',
  'msi',
  'bat',
  'cmd',
  'com',
  'scr',
  'ps1',
  'sh',
  'jar',
  'dll',
  'app',
  'deb',
  'rpm',
]

// Raster formats only. `svg` is deliberately excluded: it is scriptable XML, and marking it
// previewable invites the UI to embed uploaded markup. An SVG still uploads and downloads fine — it
// just lists as a plain file rather than rendering as a thumbnail.
export const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp']

// The blocklist above is only worth what this function is worth, so it reads the name the way
// everything downstream of it does. Windows opens `run.exe.` and `run.exe ` as `run.exe`, and
// ERPNext stores and serves those bytes as an executable either way — while the old
// `split('.').pop()` handed back `''` for the first and `'exe '` for the second, and neither is in
// BLOCKED_EXTENSIONS.
//
// Three steps, each closing one family of spellings:
//  - NFKC compatibility normalisation folds the fullwidth and compatibility forms onto their ASCII
//    equivalents, so a trailing `.` written as U+FF0E becomes a real dot and `run.` + fullwidth
//    `exe` becomes `run.exe`. Without it those are simply different strings and `includes()` says
//    no.
//  - Trailing dots, whitespace of every kind `\s` covers (tab, newline, no-break space, zero-width
//    no-break space) and C0/DEL control characters are stripped together and repeatedly, because
//    they arrive mixed and in either order, and a trailing NUL truncates the name again in a
//    C-based server or a header. Leading dots are deliberately NOT stripped: `.exe` is a name whose
//    extension is `exe`, and stripping them would turn it into a name with none.
//  - `lastIndexOf` rather than `split('.').pop()`, so "no dot at all" stays "no extension" instead
//    of becoming the whole filename.
// The control ranges skip U+0009-U+000D, which `\s` already covers.
// eslint-disable-next-line no-control-regex -- deliberately matching C0/DEL, not typos
const LEADING_NOISE = /^[\s\u0000-\u0008\u000e-\u001f\u007f]+/
// eslint-disable-next-line no-control-regex -- deliberately matching C0/DEL, not typos
const TRAILING_NOISE_CHAR = /[\s.\u0000-\u0008\u000e-\u001f\u007f]/

// Same result as `.replace(/[\s.\u0000-\u001f\u007f]+$/, '')`, as a scan from the end: the regex is
// quadratic on a long noise run followed by any other character, and the name is user-supplied.
function stripTrailingNoise(value: string): string {
  let end = value.length
  while (end > 0 && TRAILING_NOISE_CHAR.test(value.charAt(end - 1))) end--
  return value.slice(0, end)
}

const extensionOf = (fileName: string): string => {
  const normalized = stripTrailingNoise(fileName.normalize('NFKC').replace(LEADING_NOISE, ''))
  const dot = normalized.lastIndexOf('.')
  return dot === -1 ? '' : normalized.slice(dot + 1).toLowerCase()
}

// Stripping noise off the END of the name only ever defended the harmless placement of a control
// character. Embedded is the real attack: `evil.exe\u0000.png` reads as a `.png` by the rule above,
// while any consumer that truncates at the NUL — a C-based server, a `Content-Disposition` header,
// the CRLF form of the same trick — stores and serves `evil.exe`. So the name has no single
// extension; it has as many as there are ways to read it, and this returns all of them.
//
// Two readings, because the two consumers disagree and both exist: one truncates at the first
// control character, the other carries it through or drops it and keeps the whole name. A name with
// no control character in it yields the same answer twice and collapses to one candidate, so this
// costs the ordinary case nothing.
// eslint-disable-next-line no-control-regex -- deliberately matching C0/DEL, not typos
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g

function extensionCandidates(fileName: string): string[] {
  const normalized = fileName.normalize('NFKC')
  const truncated = normalized.split(CONTROL_CHARS)[0]
  const carried = normalized.replace(CONTROL_CHARS, '')
  return [...new Set([extensionOf(carried), extensionOf(truncated)])]
}

// Whether the UI may render this file as a thumbnail. A policy decision (same family as the blocklist
// above), not a mapping detail, so it lives here rather than in the Frappe mapping layer.
export function isPreviewableImage(fileName: string): boolean {
  // EVERY reading has to be an image. A name that is a `.png` one way and an `.exe` the other is
  // exactly the one the UI must not render, and `every` is what keeps this decision and the
  // blocklist below reading the same candidates.
  return extensionCandidates(fileName).every((e) => IMAGE_EXTENSIONS.includes(e))
}

export type AttachmentProblem =
  | { kind: 'too-many'; got: number; limit: number }
  | { kind: 'too-large'; fileName: string; size: number; limitBytes: number }
  | { kind: 'blocked-type'; fileName: string; extension: string }

export function validateAttachments(files: UploadCandidate[]): AttachmentProblem[] {
  const problems: AttachmentProblem[] = []
  if (files.length > MAX_FILES) {
    problems.push({ kind: 'too-many', got: files.length, limit: MAX_FILES })
  }
  for (const file of files) {
    // Blocked under ANY reading of the name is blocked. The reported `extension` is the offending
    // one, which is not always the one at the end of the string.
    const extension = extensionCandidates(file.fileName).find((e) => BLOCKED_EXTENSIONS.includes(e))
    if (extension !== undefined) {
      problems.push({ kind: 'blocked-type', fileName: file.fileName, extension })
    }
    // Not just `size > MAX`: `NaN > MAX` is false, so an unreadable size would pass the limit. A size
    // that is not a finite, non-negative number is refused under the same kind.
    if (!Number.isFinite(file.size) || file.size < 0 || file.size > MAX_FILE_BYTES) {
      problems.push({
        kind: 'too-large',
        fileName: file.fileName,
        size: file.size,
        limitBytes: MAX_FILE_BYTES,
      })
    }
  }
  return problems
}
