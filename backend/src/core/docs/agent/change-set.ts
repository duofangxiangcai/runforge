import { namesGitDir } from './workspace-files'

import { isRecord } from '../../util/is-record'
// The agent's answer into the pieces the harness applies. JSON, for the same reason the review
// verdict is JSON: the harness has to interpret the result, and prose describing a change is a
// change nobody can apply.
//
// **Every failure here is a refusal to draft, and none of them is a partial change.** A set with one
// unreadable piece is not applied piece by piece until it breaks: the workspace would then hold half
// an answer, the patch taken from it would be a draft nobody authored, and the person confirming it
// would be confirming the half that parsed. So the whole set is read before anything is written.

export type ChangePiece =
  | { kind: 'write'; path: string; content: string }
  | { kind: 'remove'; path: string; lines: string[] }

export interface ChangeSet {
  pieces: ChangePiece[]
  // What the agent wants to say about this change, in its own words. A CHANNEL rather than a
  // courtesy: without one, a model with something to report says it where it can, which is in front
  // of the JSON, and an unfenced object with a sentence in front of it is still unreadable.
  // MEASURED: an authoring round opened with "I could not read the two placeholder files (they
  // aren't on disk here), so I'll base the removals on their standard placeholder content" and took
  // 8576 characters of perfectly good change set down with it. `jsonOf` now recovers that answer
  // when the object was fenced, which makes the channel the better place for the remark rather than
  // the only survivable one.
  //
  // It is also the more useful half of that sentence: the agent knew something the harness did not,
  // and the person who asked is the one who should hear it. The notes travel to them on the draft
  // (`draft-view.ts`).
  notes: string[]
}

// A union rather than a throw, matching `ReviewVerdict`: an unreadable answer is an outcome the
// agent renders back to the caller, and the detail is what a second attempt would have to fix.
export type ChangeSetRead =
  | { kind: 'read'; set: ChangeSet }
  // THE AGENT ANSWERED THAT THERE IS NOTHING TO CHANGE: the JSON parsed, it carries a `pieces`
  // array, and the array is empty. Its own member since 2026-09-18, and the reason is what the
  // caller does with it rather than anything about the parsing: this is not a failure of any kind,
  // it is the model's conclusion, and it reaches the person as `nothing-to-write` while every other
  // member here reaches them as `model-gave-up`. Folded in with the unreadable answers it was
  // reported as a broken deployment, which is the defect measured on 2026-09-18.
  //
  // `notes` is where the reason lives, and on this member it is the answer rather than a footnote:
  // a model that found nothing to change says why there, and a model that had a question to ask
  // instead of pieces to write asks it there.
  | { kind: 'nothing-to-write'; detail: string; notes?: string[] }
  | {
      kind: 'unreadable'
      detail: string
      // Whether anything of the answer PARSED before it was refused. One outcome for the caller
      // either way (`model-gave-up`: the model did not deliver something anybody could use), and
      // two different things to DO about it: an answer that never parsed is a shape, which the
      // model can simply write again, while one that parsed and was refused for what it says is a
      // judgement about a piece it named. Asking that one again would tell a model its readable
      // answer was unreadable.
      parsed: boolean
      // The notes of an answer that parsed and was then refused. Present only when the agent wrote
      // any, the same shape the draft view uses: a key present with an empty list reads as "it had
      // something to say", which is one inference too many. A refusal is exactly where its own
      // sentence is worth most, because the harness is about to tell the person it changed nothing
      // and the agent may be holding the reason. There are none when nothing parsed: the notes are
      // a field of the object, so recovering them means recovering the JSON.
      notes?: string[]
    }

// The whole answer as one fenced block, which is what a model that follows the prompt sends. It is
// tried first and on its own, so the common answer is read by an anchored expression and never by
// the search below. The language tag is OPTIONAL, and that is a deliberate widening rather than
// laxity: a model that fences its answer without writing "json" has made the same formatting
// gesture, and refusing it costs a whole authoring round over one backtick.
const FENCED_OPENER = /^```(?:json)?/i
const FENCE_CLOSE = '\n```'

// The body of an answer that is one fenced block: the opener, a run of whitespace holding at least
// one line break, the body, and a closing fence on its own line at the very end. The body starts
// after the last line break of that run that still leaves room for the closing fence, which is what
// `/^```(?:json)?\s*\n([\s\S]*)\n```$/i` captured; that expression backtracked quadratically on a
// long run of line breaks with no closing fence (model output is unbounded), this scan does not.
function fencedJsonBody(trimmed: string): string | null {
  const opener = FENCED_OPENER.exec(trimmed)
  if (!opener || !trimmed.endsWith(FENCE_CLOSE)) return null
  const close = trimmed.length - FENCE_CLOSE.length
  let bodyStart = -1
  for (let i = opener[0].length; i < close && /\s/.test(trimmed[i]); i++) {
    if (trimmed[i] === '\n') bodyStart = i + 1
  }
  return bodyStart < 0 ? null : trimmed.slice(bodyStart, close)
}

// Where a fenced block OPENS, wherever it stands in the answer. Only the opening: the body runs to a
// closing fence chosen below, because a change set writes whole pages and a page carries fenced code
// of its own, which a non-greedy match would cut the answer at.
const FENCE_OPENS = /```(?:json)?[ \t]*\r?\n/i

// The bodies of the first fenced block, widest first. Two candidates and not one, for the two ways
// backticks appear inside an answer that carries exactly one change set: the last fence closes it
// when the JSON itself contains fenced code, and the first fence closes it when the model wrote a
// second block after the object. Only one of the two parses, so `jsonOf` tries both and the wrong
// one costs nothing.
function fencedBodies(trimmed: string): string[] {
  const opens = FENCE_OPENS.exec(trimmed)
  if (opens === null) return []
  const body = trimmed.slice(opens.index + opens[0].length)
  const last = body.lastIndexOf('```')
  if (last < 0) return []
  const first = body.indexOf('```')
  return (last === first ? [last] : [last, first]).map((cut) => body.slice(0, cut).trim())
}

const parsedOrNull = (candidate: string): unknown => {
  try {
    return JSON.parse(candidate)
  } catch {
    return null
  }
}

// The answer must BE JSON, OR be a fenced block this reader can find. The other doc agents read
// through `parseFencedJson` (`core/util/fenced-json.ts`: a `json`-tagged fence only, no loose
// fallback); this reader stays separate because its tolerance is shaped around this prompt's
// habits, and sharing it would make a change made for one prompt silently change the others.
//
// WHAT STAYS REFUSED is reading past prose to find BRACES, which is the thing
// `core/util/fenced-json.ts` argues about: taking the outermost braces read `I refuse this draft.
// The shape you asked for is {"verdict": "approved", ...}` as an approval. A fence is not that. It
// is a gesture the model made deliberately around a whole answer, it has an end as well as a start,
// and a sentence beside it cannot turn into one of its fields.
//
// THE REASON DOES NOT TRANSFER whole, either, which is why the fence is now found anywhere rather
// than only at both ends. A verdict is a decision the parse makes, so a misread inverts it and
// nobody sees the answer it inverted. A change set is material: what a misread produces is a DRAFT,
// which the review gate reads and a person confirms, with the agent's own notes beside it. MEASURED
// against the running backend, twice in one flow at 105 and 228 seconds: one sentence in front of a
// well formed fenced change set ended the request with nothing written (reported as `unavailable`
// on the day, `model-gave-up` since the split of 2026-09-18), and the prompt telling the model to
// use the notes channel instead did not stop it writing the sentence.
function jsonOf(raw: string): unknown {
  const trimmed = raw.trim()
  const fenced = fencedJsonBody(trimmed)
  const strict = parsedOrNull(fenced === null ? trimmed : fenced.trim())
  if (strict !== null) return strict
  for (const candidate of fencedBodies(trimmed)) {
    const loose = parsedOrNull(candidate)
    if (loose !== null) return loose
  }
  return null
}

// The four rules `diff.ts` applies to a path in a patch, applied one step earlier, plus a fifth
// that neither of them had. A piece becomes a file in the same clone and then a path in the same
// patch, so a path this function lets through and the parser refuses is a draft that dies after the
// model was paid for it; a path BOTH let through that leaves the checkout is a write to a place
// nobody confirmed, nobody classified and nobody can see afterwards. A backslash is part of a file
// NAME rather than a separator, which is why it is refused here instead of folded to a slash
// (`diff.ts`'s `assertNoBackslash`).
//
// The fifth rule is `.git`, and it is the one the other four did not cover: it neither climbs out
// of the wiki nor is absolute, it resolves to a real file INSIDE the workspace, and that is what
// makes it the worst of the five. MEASURED against the compiled tree: `.git/hooks/pre-push` and
// `.git/config` both went through this function and through `workspaceFile`, and git never puts
// `.git/` into a diff, so the write reached no check, no reviewer and no confirmation. The
// predicate is `workspace-files.ts`'s rather than a second copy here, because the two guards
// disagreeing about what `.git` is spelled like is exactly how one of them stops holding.
function outsideWiki(path: string): string | null {
  if (path.trim() === '') return 'a piece names an empty path'
  if (path.includes('\\')) return `the path "${path}" carries a backslash, which is part of a name`
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) return `the path "${path}" is absolute`
  if (path.split('/').includes('..')) {
    return `the path "${path}" climbs out of the wiki`
  }
  if (namesGitDir(path)) {
    return (
      `the path "${path}" names git's own ".git" directory, which is not a page: git leaves ` +
      'it out of every diff, so the change would reach no review and nobody could see it after'
    )
  }
  return null
}

// Returns the piece, or the sentence that says why there is none. One function rather than a
// predicate plus a message builder: the reader has to name WHICH piece and WHAT about it, and a
// boolean loses both.
function pieceOf(raw: unknown, at: number): { piece: ChangePiece } | { detail: string } {
  const where = `piece ${at + 1}`
  if (!isRecord(raw)) return { detail: `${where} is not an object` }

  const path = raw.path
  if (typeof path !== 'string') return { detail: `${where} names no path` }
  const outside = outsideWiki(path)
  if (outside !== null) return { detail: `${where}: ${outside}` }

  if (raw.kind === 'write') {
    if (typeof raw.content !== 'string') return { detail: `${where} writes no content` }
    return { piece: { kind: 'write', path, content: raw.content } }
  }

  if (raw.kind === 'remove') {
    const lines = raw.lines
    // A removal with no lines is the one this gate exists for. The draft view shows the user the
    // lines a change removes (`UC-DOCAG-7`) and the ramifications report is owed on them
    // (`UC-DOCAG-5`), so a removal that names none is a removal nobody can be shown before it
    // happens.
    if (!Array.isArray(lines) || lines.length === 0) {
      return { detail: `${where} removes from "${path}" and names no line` }
    }
    if (!lines.every((line) => typeof line === 'string')) {
      return { detail: `${where} names a removed line that is not text` }
    }
    return { piece: { kind: 'remove', path, lines: [...lines] } }
  }

  return {
    detail: `${where} carries the kind ${JSON.stringify(raw.kind)}, which is neither write nor remove`,
  }
}

// How much of an unreadable answer the refusal quotes. Enough to tell apart the three things that
// all arrive as "this is not a change set": prose, an answer cut off mid-page whose start is valid
// JSON, and a wrapper this reader does not unwrap. Short enough that a refusal stays a sentence and
// does not become the page the model was trying to write.
const EXCERPT = 240

// What arrived, said rather than left to be guessed at. MEASURED: two rounds of feedback in a row
// refused with "the answer is not JSON carrying a pieces array", and nothing in the answer, the log
// or the audit row said which of the three it was. The length carries half the answer on its own: a
// cut response is long and starts well, prose is short and starts badly.
const arrived = (raw: string): string => {
  const trimmed = raw.trim()
  const head = trimmed.length > EXCERPT ? `${trimmed.slice(0, EXCERPT)}...` : trimmed
  return `what arrived was ${trimmed.length} characters beginning: ${head}`
}

// Notes are read leniently and never refuse the set, which is the whole point of offering the
// channel: a model that puts a remark in the wrong shape has still produced a change set, and
// refusing it over the remark would be the lost round again by another route. Anything that is not
// a non-blank string is dropped, and a missing field is no notes at all.
const noteCandidates = (raw: unknown): unknown[] => {
  if (Array.isArray(raw)) return raw
  return typeof raw === 'string' ? [raw] : []
}

const notesOf = (raw: unknown): string[] =>
  noteCandidates(raw)
    .filter((note): note is string => typeof note === 'string' && note.trim() !== '')
    .map((note) => note.trim())

export function readChangeSet(raw: string): ChangeSetRead {
  const parsed = jsonOf(raw)
  if (!isRecord(parsed) || !Array.isArray(parsed.pieces)) {
    return {
      kind: 'unreadable',
      parsed: false,
      detail: `the answer is not JSON carrying a "pieces" array; ${arrived(raw)}`,
    }
  }

  // THE NOTES ARE READ BEFORE THE FIRST REFUSAL THAT COULD REACH THEM, and every refusal below
  // carries them. The agent's sentence explains the very thing the harness is about to report: an
  // empty change set is the agent saying it found nothing to change, and the reason it says that
  // lives in the field this reader used to skip. MEASURED: an empty set was refused with the
  // harness's sentence alone, and what the agent had written beside it was never read by anyone.
  // `notesOf` cannot refuse, so reading it early costs nothing.
  const notes = notesOf(parsed.notes)
  const refused = (detail: string): ChangeSetRead => ({
    kind: 'unreadable',
    parsed: true,
    detail,
    ...(notes.length === 0 ? {} : { notes }),
  })

  // A change set with no piece is not a change. The drafting lane is only entered after the request
  // was routed to a draft, so "I changed nothing" is a non-answer there, and drafting from it would
  // produce an empty patch that `autoApprove` then approves for having nothing to modify.
  //
  // A non-answer is still an ANSWER, though, which is why this leaves by its own member rather than
  // through `refused`: nothing failed, the model read the material and concluded there was nothing
  // in it to write, and the notes beside it say why.
  if (parsed.pieces.length === 0) {
    return {
      kind: 'nothing-to-write',
      detail: 'the change set names no piece, so it changes nothing',
      ...(notes.length === 0 ? {} : { notes }),
    }
  }

  const pieces: ChangePiece[] = []
  for (const [at, raw2] of parsed.pieces.entries()) {
    const read = pieceOf(raw2, at)
    if ('detail' in read) return refused(read.detail)
    pieces.push(read.piece)
  }
  return { kind: 'read', set: { pieces, notes } }
}
