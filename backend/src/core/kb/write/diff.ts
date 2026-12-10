import type { DiffFile, FileChangeKind } from './write-shapes'

// The draft's patch turned into the `DiffFile[]` the class decision of `UC-KNOW-12` reads. A draft
// is held as a git diff and the material the workspace hands over carries the patch text and
// nothing derived from it (`write-shapes.ts`'s `WorkspaceMaterial`), so this is the one place where
// that text becomes the list of files somebody has to answer for. No `git apply --numstat` for the
// same reason: the classifier judges the draft, not a working tree, and a subprocess would move the
// decision below into another program's exit code.
//
// It FAILS CLOSED, which is the whole design of the unit rather than a defensive habit.
// `classifyDraft` forces a draft to a human confirmation from what it finds in this list, and every
// removal is forced because the ramifications report is owed to a person before the removal
// (`know-knowledge-and-context-architecture.md:312-313`). A file this parser overlooks is therefore a
// file nobody classifies, and a removal it overlooks is a removal that lands without a person
// confirming it. So anything it cannot account for raises `MalformedPatchError`: a draft that cannot
// be read in full is a draft nobody writes, and that is a refusal somebody sees, while a skipped line
// is a hole nobody sees.

// A patch this parser will not vouch for. It carries the offending line, because the only useful
// answer to "why was my draft refused" is the text that could not be read.
export class MalformedPatchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MalformedPatchError'
  }
}

const HEADER_MARKER = 'diff --git '

// The counts are optional in a hunk header and mean one when absent (`@@ -1 +1 @@`). Trailing text
// after the closing `@@` is git's section heading and carries nothing this parser needs.
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

// Metadata this parser reads and then has no use for. Listed exhaustively on purpose: an unknown
// metadata line raises rather than being skipped, so anything git learns to emit shows up as a
// refused draft and not as a file that quietly went missing from the classification.
const IGNORED_METADATA = ['index ', 'old mode ', 'new mode ', 'similarity index ', 'dissimilarity ']

// The escapes git writes inside a quoted path, minus the octal form which needs arithmetic.
const CHARACTER_ESCAPES: Record<string, string> = {
  // The bell, spelled out rather than written as a literal: a control character in a source file is
  // invisible to the next reader.
  a: String.fromCodePoint(7),
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
  '"': '"',
  '\\': '\\',
}

// One `diff --git` section while it is being read. The line counts accumulate here because a section
// can carry several hunks and `DiffFile` wants one number per file (`write-shapes.ts`).
interface Section {
  // Kept verbatim so an error can name the section a reader has to go and look at.
  header: string
  headerOldPath: string
  headerNewPath: string
  minusPath?: string
  plusPath?: string
  fromDevNull: boolean
  toDevNull: boolean
  newFileMode: boolean
  deletedFileMode: boolean
  renameFrom?: string
  renameTo?: string
  copyFrom?: string
  copyTo?: string
  addedLines: number
  removedLines: number
  // The same body lines measured in characters, each with the newline that ends it, which is the
  // unit a page's `content.length` is measured in. `lastBody` is the side of the body line read
  // last, because git's no-newline marker describes the line BEFORE it and takes back that newline.
  addedCharacters: number
  removedCharacters: number
  lastBody: '+' | '-' | ' ' | null
  // The body lines the current hunk still owes, from its header. This is what makes a body line
  // unambiguously a body line: without it, a context line whose leading space was lost somewhere
  // could read as a `diff --git` header, and a `+++ b/x` inside a hunk body could read as a file
  // header, which would let a patch smuggle a page past the classifier or invent one that is not
  // there.
  hunk: { oldLeft: number; newLeft: number } | null
}

// Decodes a path git had to quote. Byte level rather than character level, because git writes a
// non-ASCII byte as its own octal escape and one character is several of them: decoding each escape
// as a code point would turn a two-byte character into two replacement characters.
//
// Returns null rather than throwing, because the caller also uses this to decide whether a candidate
// split of the `diff --git` line is a path token at all.
function decodeQuotedPath(token: string): string | null {
  const bytes: number[] = []
  let literal = ''
  const flush = (): void => {
    if (literal !== '') {
      bytes.push(...Buffer.from(literal, 'utf8'))
      literal = ''
    }
  }

  let at = 1
  while (at < token.length) {
    const char = token[at]
    if (char === '"') {
      // The closing quote has to end the token. Anything after it means the split that produced this
      // token cut the line inside a quoted path.
      if (at !== token.length - 1) {
        return null
      }
      flush()
      return Buffer.from(bytes).toString('utf8')
    }
    if (char !== '\\') {
      literal += char
      at += 1
      continue
    }
    const escape = decodeEscape(token, at)
    if (escape === null) {
      return null
    }
    if (typeof escape === 'number') {
      flush()
      bytes.push(escape)
      at += 4
    } else {
      literal += escape
      at += 2
    }
  }
  // No closing quote at all.
  return null
}

// The escape whose backslash stands at `at`: the byte of the three-digit octal form, the text of a
// named escape, or null. An escape nobody here knows is null too: the decoded path would be a guess,
// and a guessed path is a page classified under a name it does not have.
function decodeEscape(token: string, at: number): number | string | null {
  const escaped = token[at + 1]
  if (escaped === undefined) {
    return null
  }
  if (escaped >= '0' && escaped <= '7') {
    const octal = token.slice(at + 1, at + 4)
    return /^[0-7]{3}$/.test(octal) ? Number.parseInt(octal, 8) : null
  }
  return CHARACTER_ESCAPES[escaped] ?? null
}

// A path token as it stands on the line, still carrying git's `a/` or `b/` prefix. Null means "this
// is not a readable path token".
function readToken(token: string): string | null {
  if (token.startsWith('"')) {
    return decodeQuotedPath(token)
  }
  // An unquoted tab can only be the timestamp separator of a non-git unified diff, because a tab
  // inside a real path arrives quoted as `\t`. Cutting there beats keeping a path with a date in it,
  // which would be a wrong path rather than a refusal.
  const tab = token.indexOf('\t')
  return tab === -1 ? token : token.slice(0, tab)
}

// Exactly one prefix, never a loop: a page really living in a directory called `a` arrives as
// `a/a/page.md`, and stripping greedily would rename it.
function stripOnePrefix(path: string): string {
  return path.startsWith('a/') || path.startsWith('b/') ? path.slice(2) : path
}

// Git writes a repository path with forward slashes on EVERY platform, Windows included: the
// separator in a patch is `/`, and a backslash reaches this parser only because git had to quote it
// (`\\` or the octal `\134`) as an ordinary character of the file name. So a backslash that survives
// decoding is part of the NAME, and there is no Windows separator here to normalise. Folding it to a
// slash would hand the rest of the gate a DIFFERENT page: on Linux `guidelines\node.md` and
// `guidelines/node.md` are two pages, and the fold made the first one read, classified, checked and
// receipted as the second, so the L3 rule of one page could be applied to the other and the receipt
// could name a page that was never written. That is an alias in the identity everything downstream
// rests on, so the answer is a refusal rather than a rewrite: it is strictly stronger than folding,
// it keeps the parser fail-closed as the note at the top of this file promises, and a traversal
// spelled `..\..\etc\passwd` is now refused here, earlier than the `..` check below and without that
// check having to see a shape the patch never contained.
function assertNoBackslash(path: string, context: string): void {
  if (path.includes('\\')) {
    throw new MalformedPatchError(
      `A backslash in a patch path is part of the file name, not a separator: ${context}`,
    )
  }
}

// The check this whole file exists to make survivable. The patch is applied mechanically later
// (`write-shapes.ts`'s `WorkspaceMaterial.patch`), so a path that leaves the wiki checkout is a
// write to a place nobody confirmed, nobody classified and nobody can see afterwards.
function assertRepositoryPath(path: string, context: string): void {
  if (path === '') {
    throw new MalformedPatchError(`An empty path is not a repository path: ${context}`)
  }
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) {
    throw new MalformedPatchError(`Path escapes the repository, it is absolute: ${path}`)
  }
  if (path.split('/').includes('..')) {
    throw new MalformedPatchError(`Path escapes the repository: ${path}`)
  }
}

// Reads one path token into a repo-relative path, or raises. `stripPrefix` is false for the
// `rename from` and `copy to` lines: those name the path repo-relative already, so stripping there
// would eat a real top-level directory called `a`.
function toRepositoryPath(token: string, stripPrefix: boolean, context: string): string {
  const decoded = readToken(token)
  if (decoded === null) {
    throw new MalformedPatchError(`Unreadable path in: ${context}`)
  }
  // Before the prefix is stripped, so `a/x\y.md` and `x\y.md` are refused alike; a git prefix never
  // carries a backslash itself, so nothing is lost by checking the token whole.
  assertNoBackslash(decoded, context)
  const path = stripPrefix ? stripOnePrefix(decoded) : decoded
  assertRepositoryPath(path, context)
  return path
}

// The two paths of a `diff --git` line. Git separates them with a space and does NOT quote a path
// merely because it contains one, so the line is genuinely ambiguous and is resolved rather than
// split: the candidate whose two sides name the same path wins (every section except a rename or a
// copy), otherwise a single `a/` plus `b/` candidate wins (a rename, whose `rename from` and
// `rename to` lines are preferred anyway), and anything else is refused.
function resolveHeaderPaths(line: string): { oldPath: string; newPath: string } {
  const rest = line.slice(HEADER_MARKER.length)
  const candidates: { left: string; right: string }[] = []
  for (let at = 0; at < rest.length; at += 1) {
    if (rest[at] !== ' ') {
      continue
    }
    const left = readToken(rest.slice(0, at))
    const right = readToken(rest.slice(at + 1))
    if (left === null || right === null || !left.startsWith('a/') || !right.startsWith('b/')) {
      continue
    }
    candidates.push({ left: left.slice(2), right: right.slice(2) })
  }

  const sameName = candidates.find((candidate) => candidate.left === candidate.right)
  const chosen = sameName ?? (candidates.length === 1 ? candidates[0] : undefined)
  if (chosen === undefined) {
    throw new MalformedPatchError(`Unresolvable file header: ${line}`)
  }
  // The same refusal as in `toRepositoryPath`, and for the same reason: the header is where a page's
  // name is read when the section carries no `---`/`+++` lines at all (a mode change, a pure rename),
  // so folding here would alias exactly the pages that have no second spelling to fall back on.
  const oldPath = chosen.left
  const newPath = chosen.right
  assertNoBackslash(oldPath, line)
  assertNoBackslash(newPath, line)
  assertRepositoryPath(oldPath, line)
  assertRepositoryPath(newPath, line)
  return { oldPath, newPath }
}

function startSection(line: string): Section {
  const { oldPath, newPath } = resolveHeaderPaths(line)
  return {
    header: line,
    headerOldPath: oldPath,
    headerNewPath: newPath,
    fromDevNull: false,
    toDevNull: false,
    newFileMode: false,
    deletedFileMode: false,
    addedLines: 0,
    removedLines: 0,
    addedCharacters: 0,
    removedCharacters: 0,
    lastBody: null,
    hunk: null,
  }
}

// `DiffFile` plus the character counts, which only `characterDeltasOf` reads. Kept off `DiffFile`
// itself because that shape is what the class decision and the stored draft carry, and the
// characters are a fact for the reviewer's rendering alone.
interface CountedFile extends DiffFile {
  addedCharacters: number
  removedCharacters: number
}

// The no-newline marker takes back the newline of the body line before it. A context line's
// newline was never counted, so there is nothing to take back.
function noNewline(section: Section): void {
  if (section.lastBody === '+') section.addedCharacters -= 1
  if (section.lastBody === '-') section.removedCharacters -= 1
  section.lastBody = null
}

function toDiffFiles(section: Section): CountedFile[] {
  const counts = {
    addedLines: section.addedLines,
    removedLines: section.removedLines,
    addedCharacters: section.addedCharacters,
    removedCharacters: section.removedCharacters,
  }

  if (section.renameFrom !== undefined || section.renameTo !== undefined) {
    if (section.renameFrom === undefined || section.renameTo === undefined) {
      throw new MalformedPatchError(`A rename names only one of its two ends: ${section.header}`)
    }
    // TWO entries, deliberately. A rename REMOVES the old page, and the class decision has to force
    // a removal (`know-knowledge-and-context-architecture.md:312-313`); a fourth kind would give the
    // classifier a case in which it must remember to force, which is the reason the shape has three
    // kinds and not four (`write-shapes.ts:39-42`). The body counts go to the page that survives:
    // they describe the delta between the old content and the new one, and the removal entry states
    // nothing about size the patch does not carry.
    return [
      {
        path: section.renameFrom,
        kind: 'removed',
        addedLines: 0,
        removedLines: 0,
        addedCharacters: 0,
        removedCharacters: 0,
      },
      { path: section.renameTo, kind: 'added', ...counts },
    ]
  }

  if (section.copyFrom !== undefined || section.copyTo !== undefined) {
    if (section.copyFrom === undefined || section.copyTo === undefined) {
      throw new MalformedPatchError(`A copy names only one of its two ends: ${section.header}`)
    }
    // A copy leaves the source alone, so only the target is a change. It is an addition of a page
    // whose text already exists elsewhere, which is exactly what the duplicate check of `UC-KNOW-28`
    // is for, and that check reads the resulting page rather than this list.
    return [{ path: section.copyTo, kind: 'added', ...counts }]
  }

  // Removal wins when a section somehow claims to be both: forcing a confirmation is the safe
  // direction, and a page classified as added when it is in fact removed is the one mistake here
  // that lands unconfirmed.
  const kind = changeKindOf(section)

  // The `---` and `+++` paths first, because they each carry ONE path and are therefore unambiguous
  // where the header is not. A removed page's surviving name is the `---` side; every other kind's
  // is the `+++` side.
  const path =
    kind === 'removed'
      ? (section.minusPath ?? section.plusPath ?? section.headerOldPath)
      : (section.plusPath ?? section.minusPath ?? section.headerNewPath)

  return [{ path, kind, ...counts }]
}

// Removal wins when a section somehow claims to be both (see `toDiffFiles`).
function changeKindOf(section: Section): FileChangeKind {
  if (section.deletedFileMode || section.toDevNull) return 'removed'
  if (section.newFileMode || section.fromDevNull) return 'added'
  return 'modified'
}

// Turns a unified diff into one entry per changed file, in the order the patch names them. Raises
// `MalformedPatchError` for anything it cannot account for; see the note at the top of this file for
// why that is the only safe failure here.
export function parseUnifiedDiff(patch: string): DiffFile[] {
  return parseCounted(patch).map(({ path, kind, addedLines, removedLines }) => ({
    path,
    kind,
    addedLines,
    removedLines,
  }))
}

// Characters added minus characters removed, per file path, read by the same parser as the line
// counts so the two can never describe different files. The plan hands the doc-review agent "the
// character delta" per file because value per character is judged in characters, and a line delta
// is a different quantity: one long line replacing one short one is a line delta of zero.
//
// Raises `MalformedPatchError` like `parseUnifiedDiff`. A draft's patch has already been through
// that parser when the draft was formed (`draft.ts`), so a real draft never raises here.
export function characterDeltasOf(patch: string): ReadonlyMap<string, number> {
  return new Map(
    parseCounted(patch).map((file) => [file.path, file.addedCharacters - file.removedCharacters]),
  )
}

function parseCounted(patch: string): CountedFile[] {
  const lines = patch.split(/\r?\n/)
  // A trailing newline terminates the last line, it does not start another one. Dropping the empty
  // tail here keeps a truncated hunk from being completed by a phantom context line.
  if (lines.at(-1) === '') {
    lines.pop()
  }

  const files: CountedFile[] = []
  let section: Section | null = null

  for (const line of lines) {
    // Body lines first, and only while the current hunk still owes lines. Everything a hunk body can
    // contain is content, including text that looks like a header.
    if (section?.hunk) {
      readHunkLine(section, section.hunk, line)
      continue
    }

    if (line.startsWith(HEADER_MARKER)) {
      closeSection(section, files)
      section = startSection(line)
      continue
    }

    if (section === null) {
      if (line.trim() === '') {
        continue
      }
      // Content before the first header means the patch is not the git diff this parser was handed,
      // or it is one with a piece missing. Either way the files it names are unknown.
      throw new MalformedPatchError(`Patch content before the first file header: ${line}`)
    }

    readSectionLine(section, line)
  }

  closeSection(section, files)
  return files
}

function closeSection(section: Section | null, files: CountedFile[]): void {
  if (section === null) {
    return
  }
  if (section.hunk !== null) {
    throw new MalformedPatchError(
      `A hunk ends before the lines its header declares: ${section.header}`,
    )
  }
  files.push(...toDiffFiles(section))
}

// One line of a hunk body, counted against what the hunk header declared.
function readHunkLine(
  section: Section,
  hunk: { oldLeft: number; newLeft: number },
  line: string,
): void {
  // A context line whose single leading space was lost in transport is still unambiguously
  // context: it can hide neither a `+` nor a `-`, which are the only two markers that count.
  const marker = line === '' ? ' ' : line[0]
  if (marker === '\\') {
    // `\ No newline at end of file` describes the line before it and is not a line of the file.
    noNewline(section)
  } else if (marker === '+') {
    // `line.length` is the text plus its newline: the one-character marker stands in for the
    // newline the split removed.
    section.addedLines += 1
    section.addedCharacters += line.length
    section.lastBody = '+'
    hunk.newLeft -= 1
  } else if (marker === '-') {
    section.removedLines += 1
    section.removedCharacters += line.length
    section.lastBody = '-'
    hunk.oldLeft -= 1
  } else if (marker === ' ') {
    section.lastBody = ' '
    hunk.oldLeft -= 1
    hunk.newLeft -= 1
  } else {
    throw new MalformedPatchError(`Unexpected line inside a hunk: ${line}`)
  }
  if (hunk.oldLeft < 0 || hunk.newLeft < 0) {
    throw new MalformedPatchError(`A hunk carries more lines than it declares: ${line}`)
  }
  if (hunk.oldLeft === 0 && hunk.newLeft === 0) {
    section.hunk = null
  }
}

// One line of a file section outside any hunk body.
function readSectionLine(section: Section, line: string): void {
  if (line.trim() === '' || line.startsWith('\\')) {
    // The no-newline marker of the LAST body line arrives here rather than in the hunk above,
    // because the hunk's declared counts are already satisfied by then.
    if (line.startsWith('\\')) noNewline(section)
    return
  }
  if (readSidePath(section, line)) {
    return
  }
  if (line.startsWith('@@')) {
    startHunk(section, line)
    return
  }
  if (readExtendedHeader(section, line)) {
    return
  }
  assertIgnorableLine(section, line)
}

// The `---` and `+++` lines. Returns false when the line is neither.
function readSidePath(section: Section, line: string): boolean {
  const minus = line.startsWith('--- ')
  if (!minus && !line.startsWith('+++ ')) {
    return false
  }
  const token = line.slice(4)
  if (token === '/dev/null') {
    if (minus) section.fromDevNull = true
    else section.toDevNull = true
  } else {
    const path = toRepositoryPath(token, true, line)
    if (minus) section.minusPath = path
    else section.plusPath = path
  }
  return true
}

function startHunk(section: Section, line: string): void {
  const match = HUNK_HEADER.exec(line)
  if (match === null) {
    throw new MalformedPatchError(`Malformed hunk header: ${line}`)
  }
  const oldLeft = match[2] === undefined ? 1 : Number(match[2])
  const newLeft = match[4] === undefined ? 1 : Number(match[4])
  section.hunk = oldLeft === 0 && newLeft === 0 ? null : { oldLeft, newLeft }
  section.lastBody = null
}

// The extended header lines that name a path repo-relative already, with the field each one sets.
const NAMED_PATH_LINES: readonly [string, 'renameFrom' | 'renameTo' | 'copyFrom' | 'copyTo'][] = [
  ['rename from ', 'renameFrom'],
  ['rename to ', 'renameTo'],
  ['copy from ', 'copyFrom'],
  ['copy to ', 'copyTo'],
]

// The mode and rename/copy lines of git's extended header. Returns false when the line is none of them.
function readExtendedHeader(section: Section, line: string): boolean {
  if (line.startsWith('new file mode ')) {
    section.newFileMode = true
    return true
  }
  if (line.startsWith('deleted file mode ')) {
    section.deletedFileMode = true
    return true
  }
  const named = NAMED_PATH_LINES.find(([prefix]) => line.startsWith(prefix))
  if (named === undefined) {
    return false
  }
  const [prefix, field] = named
  section[field] = toRepositoryPath(line.slice(prefix.length), false, line)
  return true
}

// Every other line in a file section is either metadata this parser knowingly skips, or a refusal.
function assertIgnorableLine(section: Section, line: string): void {
  // A wiki page is text. A binary blob is a change none of the mechanical checks can read, and
  // letting it through would report a page they found nothing wrong with because they could not
  // look at it. Both of git's binary forms are refused: the payload and the bare notice.
  if (line.startsWith('GIT binary patch')) {
    throw new MalformedPatchError(`A binary patch is not a wiki page: ${section.header}`)
  }
  if (line.startsWith('Binary files ') && line.endsWith('differ')) {
    throw new MalformedPatchError(`A binary change is not a wiki page: ${line}`)
  }

  if (IGNORED_METADATA.some((prefix) => line.startsWith(prefix))) {
    return
  }

  if (line.startsWith('+') || line.startsWith('-') || line.startsWith(' ')) {
    // A body line no hunk header accounted for: its file, its side and its position are all guesses.
    throw new MalformedPatchError(`Body line outside a hunk: ${line}`)
  }

  throw new MalformedPatchError(`Unexpected line in a file section: ${line}`)
}

// Every line a patch deletes, with the `-` the patch itself writes in front of it. Two readers want
// exactly this list: the removal diff the doc-review agent is shown (`docs/review/review-prompt.ts`)
// and the removed text the draft view hands the user (`docs/agent/draft-view.ts`). One parser serves
// both, because two readers of one patch that disagree about what it deletes would show the reviewer
// and the user two different removals, and nothing would report the difference.
//
// The guidelines make the removal diff its own input for a reason: silent information loss reads
// BETTER than what it replaced, and nothing in the output signals what went missing, so the removal
// diff is the only check that catches it. Read from the patch rather than recomputed, because the
// patch is what the draft IS.
//
// **This function must never drop a real removal.** A dash-count filter (`!line.startsWith('---')`)
// looks right and is not: a removed line is written as `-` plus its original text, so a removed
// Markdown thematic break (`---`) appears in the patch as `----`, which also starts with `---` and
// was silently discarded. That is the one category of removal this whole mechanism exists to catch,
// made uncatchable by the mechanism itself. A unified diff's `--- a/path` header is told apart from
// content by what FOLLOWS it, not by its own prefix: the header always arrives as a pair, `---`
// immediately followed by `+++` on the next line. Content lines are never followed that way, so
// pairing is a safe test even when the content itself starts with any number of dashes. Do not
// "fix" this by tightening the prefix to `'--- '` (with a space): a removed line whose original text
// is `-- something` still collides, and that trades one silent miss for a narrower one.
//
// Split on `\n` alone and never on `/\r?\n/`, unlike `parseUnifiedDiff` above. The result joined
// with `\n` has to be byte for byte what `review-prompt.ts` rendered before this function existed,
// and the workspace pins `core.eol=lf` (`git-workspace.ts`), so a patch that reaches here carries no
// carriage returns to strip in the first place.
export function removedLinesOf(patch: string): string[] {
  const lines = patch.split('\n')
  return lines.filter((line, i) => {
    if (!line.startsWith('-')) return false
    if (line.startsWith('---') && lines[i + 1]?.startsWith('+++')) return false
    return true
  })
}
