// Client-side attachment rules for the ticket create dialog.
//
// These deliberately mirror `backend/src/relay/attachment-rules.ts` — the same limits, the same
// blocklist, the same "svg is not a previewable image" call. The duplication is the point: the server
// copy is the boundary that counts (a client check is advice, not enforcement), and this copy exists
// so a user learns a file is too big while picking it rather than after a failed submit. Keep the two
// in sync by hand, the same way relay-contract.ts mirrors the I/O shapes; the limits and both lists are
// exported on both sides so src/test/contractMirrors.crosscheck.spec.ts compares them.

export const MAX_FILE_BYTES = 10 * 1024 * 1024
export const MAX_FILES = 5

// Executables and script wrappers. A ticket attachment is evidence (a screenshot, a log, a spec) that
// the other side is invited to open, so nothing here has a legitimate use. A blocklist, not an
// allowlist: the field stays open to arbitrary document types.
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

// Raster formats only. `svg` is excluded on purpose: it is scriptable XML, and marking it previewable
// would invite the UI to embed uploaded markup. An SVG still uploads and downloads — it just lists as
// a plain file instead of rendering as a thumbnail.
export const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp']

// Reads a name the way the server's `extensionOf`/`extensionCandidates` do, so the client refuses
// what the server refuses. A plain `split('.').pop()` handed back `''` for `run.exe.` and `'exe '`
// for `run.exe `, both of which Windows opens as `run.exe`. The backend file explains each step:
// NFKC folds fullwidth dots and letters onto ASCII, trailing dots/whitespace/control characters are
// stripped, and a control character inside the name gives two readings (truncated at it, and with it
// dropped), because consumers disagree on which one they store.
// The control ranges skip U+0009-U+000D, which `\s` already covers.
// eslint-disable-next-line no-control-regex -- deliberately matching C0/DEL, not typos
const LEADING_NOISE = /^[\s\u0000-\u0008\u000e-\u001f\u007f]+/
// eslint-disable-next-line no-control-regex -- deliberately matching C0/DEL, not typos
const TRAILING_NOISE_CHAR = /[\s.\u0000-\u0008\u000e-\u001f\u007f]/
// eslint-disable-next-line no-control-regex -- deliberately matching C0/DEL, not typos
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g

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

function extensionCandidates(fileName: string): string[] {
  const normalized = fileName.normalize('NFKC')
  const truncated = normalized.split(CONTROL_CHARS)[0]
  const carried = normalized.replace(CONTROL_CHARS, '')
  return [...new Set([extensionOf(carried), extensionOf(truncated)])]
}

// Every reading has to be an image: a name that is a `.png` one way and an `.exe` the other is
// exactly the one the UI must not render.
export function isPreviewableImage(fileName: string): boolean {
  return extensionCandidates(fileName).every((e) => IMAGE_EXTENSIONS.includes(e))
}

// Why one pick was refused. The view turns this into a localized message; keeping it structured means
// the rule module never holds copy in one language.
export type PickRejection =
  | { kind: 'too-many'; limit: number }
  | { kind: 'too-large'; limitBytes: number }
  | { kind: 'blocked-type'; extension: string }

// Judge one newly picked file against the rules and the files already staged. `null` = accept.
// Shaped per-file (rather than per-list like the backend's `validateAttachments`) because that is how
// the upload widget asks: one candidate at a time, with the current list for context.
export function rejectPick(
  file: { name: string; size: number },
  currentCount: number,
): PickRejection | null {
  if (currentCount >= MAX_FILES) {
    return { kind: 'too-many', limit: MAX_FILES }
  }
  // Blocked under any reading of the name is blocked; the reported extension is the offending one.
  const extension = extensionCandidates(file.name).find((e) => BLOCKED_EXTENSIONS.includes(e))
  if (extension !== undefined) {
    return { kind: 'blocked-type', extension }
  }
  if (file.size > MAX_FILE_BYTES) {
    return { kind: 'too-large', limitBytes: MAX_FILE_BYTES }
  }
  return null
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`
  }
  // Decided on the rounded figure: 1048575 bytes is 1023.999 KB, which would print as "1024.0 KB".
  const kb = (bytes / 1024).toFixed(1)
  return Number(kb) < 1024 ? `${kb} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

// Hand fetched bytes to the browser as a download. Attachments are fetched authenticated, so there is
// no URL to link to: the blob becomes a temporary object URL that lives only for the length of the
// click.
export function saveBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  link.click()
  URL.revokeObjectURL(url)
}
