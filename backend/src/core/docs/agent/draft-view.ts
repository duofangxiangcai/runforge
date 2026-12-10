import { removedLinesOf } from '../../kb/write/diff'
import type {
  Draft,
  FileChangeKind,
  MechanicalFinding,
  ReviewVerdict,
} from '../../kb/write/write-shapes'

// The draft as the user is shown it (`UC-DOCAG-7`, `UC-DOCAG-6`). Data and nothing else: the
// use-case asks for a machine-readable change, so a sentence describing the draft would satisfy the
// word "draft" and fail the word "machine-readable".
//
// **Every field is read from the draft, and none of it from the change set the model answered
// with.** The change set is a claim about what the agent meant to do; the patch is what it did. The
// two agree for every ordinary draft, which is precisely why showing the claim would look right for
// a long time: a piece that names a line it did not remove, or removes a line it did not name,
// shows up nowhere except here.

export interface DraftPiece {
  // The target file path of this piece of text, inside the wiki. `placeOf` decided it and the patch
  // records it; this is the second of those, so a page the agent touched without being asked is in
  // the list too.
  path: string
  kind: FileChangeKind
  // The page as the draft leaves it. Absent for a removed page: there is no content left, and
  // showing the OLD text here would present what is going as what is arriving.
  content?: string
  // Per file, because the patch's removed lines are one list for the whole draft (see below). The
  // count comes from the same parse as the class decision, so the number a user reads and the
  // number that forced the confirmation are one number.
  removedLineCount: number
}

// What one round of feedback did to one page, against the draft the user was last handed.
//
// BESIDE the base diff and never instead of it. `DraftView.removedLines` answers "what does this
// draft take out of the wiki", which is the question the forced confirmation of `UC-KNOW-12` is
// decided on, and it is honestly zero for a page the chain added in an earlier round and then cut
// text out of in this one. MEASURED: a round asked to delete two paragraphs of a drafted page
// reported `removedLines: []` and `removedLineCount: 0`, both correct against the base and both
// useless to the person checking that the round removed what they asked for and nothing else.
export interface RoundChange {
  path: string
  // The lines this round put into the page and took out of it, in page order and without any diff
  // marker. A page the round left byte for byte alone carries no entry at all, so the list is what
  // the round touched rather than what the draft holds.
  addedLines: string[]
  removedLines: string[]
}

export interface DraftView {
  // The identity that survives between the two calls of `UC-KNOW-10`, and the id the second call
  // authorizes by. Both halves, because a draft is addressed as `(chain, id)` and the id alone is
  // never a key.
  chain: string
  draftId: string
  wiki: string
  base: string
  pieces: DraftPiece[]
  // Every line this draft deletes, in patch order, with the diff marker stripped. One flat list
  // rather than a list per piece: `removedLinesOf` is the parser the doc-review agent's removal diff
  // also reads, and splitting the result per file would be a second reader of one patch, which is
  // the thing Task 15 removed. `removedLineCount` above says how many belong to each file.
  removedLines: string[]
  // Feedback rounds this chain has spent, straight off the draft (`Draft.rounds`, counted at
  // submission). It is here because every drafted answer asks the user to spend the next one and
  // said nothing about the budget it is spent from: a person on their third round could not tell
  // whether they had seven left or none, and the cap is what ends the rounds with the draft they
  // are holding (`UC-KNOW-30`).
  rounds: number
  // The configured cap those rounds are spent against. `rounds` above is what the chain has spent
  // and this is what it may spend, so the rounds LEFT is the difference, and it is stated as that
  // pair rather than as a third field: one fact with one source cannot go stale against itself.
  //
  // NOT FILLED HERE, because the number is not on the draft: it lives on the draft store
  // (`KB_WRITE_FEEDBACK_CAP` via `DraftStorePort.cap`) and this projection is pure over one draft.
  // `DocAgentService` sets it on every view it hands over, reading `WriteGateService.feedbackCap`.
  // Absent therefore means "this view does not know the number", never "there is no cap", and a ten
  // written in by hand would be a lie in every deployment that configured another one
  // (`write-gate.ts` refuses the same invention in its own refusal text).
  feedbackCap?: number
  // What the doc-review agent said, when it was asked. Present is what "a draft that passed the
  // doc-review agent" looks like to the user (`UC-DOCAG-6`); absent means no verdict was recorded
  // and the view says nothing rather than implying one.
  //
  // A refusal carrying `outage` is the verdict of a reviewer that never read this draft
  // (`write-shapes.ts`). It arrives here whole, and this is the channel it arrives on: the agent
  // spends no repair round on it, so the draft the person is handed is the one the reviewer was
  // asked about, and the reason it carries no reading is on it rather than only in a log.
  review?: ReviewVerdict
  // How many readings that verdict cost, straight off the draft. A refusal means the reviewer said
  // no to every attempt it was given, and without the number a reader cannot tell a verdict that
  // was reached from one the harness settled itself: `autoApprove` answers at zero rounds, and so
  // does a draft whose mechanical findings kept the reviewer from being asked at all.
  reviewRounds: number
  // What the mechanical checks found, when they found anything. Present means the agent could not
  // repair them within its attempts, and it is the reason this field exists at all: such a draft is
  // refused by the gate one step before the review, so a user handed it without the findings gets
  // something they cannot authorize and no sentence anywhere saying why. An absent `review` beside a
  // present `checks` is the same fact twice: the reviewer is never asked about a flagged draft.
  checks?: MechanicalFinding[]
  // What this round changed against the draft the user was last handed, page by page. Absent on the
  // first draft of a chain, where there is no earlier draft and the base diff above IS the round.
  //
  // PRESENT AND EMPTY IS A STATEMENT, which is the opposite rule from `review` and `checks` above
  // and holds for the opposite reason: presence here means the comparison was made, so an empty
  // list says the round changed no page text at all. Their absence is the harness having nothing to
  // report, this one's is the harness having nothing to compare against.
  sinceLastRound?: RoundChange[]
  // What the agent said beside the change it wrote, from the change set's own `notes` field. Present
  // only when it said something.
  //
  // It is the reason that field exists: a model with a remark to make says it somewhere, and without
  // a channel that somewhere is in front of the JSON, where it takes the whole answer down. Giving it
  // one turns a lost round into the more useful thing, because what the agent knew and the harness
  // did not is exactly what the person who asked should hear. MEASURED, as prose that cost a round:
  // "I could not read the two placeholder files (they aren't on disk here), so I'll base the removals
  // on their standard placeholder content".
  //
  // NOT set by `draftViewOf`: the notes belong to the authoring round rather than to the draft the
  // gate assembled, so `DocAgentService` adds them where it has both in hand.
  notes?: string[]
  // What the HARNESS's own repair rounds said, kept apart from `notes` above rather than replacing
  // them. A repair round answers a mechanical check or a refused review, not the person, and it
  // writes about the intermediate draft it was shown, which is a draft the user never saw.
  //
  // MEASURED as a flat contradiction on the running deployment, twice: the notes handed over said a
  // page "bleibt unveraendert" while that page had changed in the round the user was reading, and a
  // round whose own diff created a table reported that the section "is already at the end of the
  // page ... so no further restructuring was needed". Both were honest reports about a repair
  // attempt, read as false reports about the round. Separated, a user can tell which edits answer
  // their feedback and which answer a check.
  //
  // NOT set by `draftViewOf`, for the same reason `notes` is not: only `DocAgentService` runs the
  // repair loop and knows which round said what.
  repairNotes?: string[]
}

// `previous` is the draft this one was produced FROM, which on the feedback lane is the draft the
// user gave feedback on and is absent everywhere else. It is a parameter rather than a lookup
// because this function stays pure: the chain's history lives in the draft store, and a projection
// that read it would be the second reader of one patch this file's own note argues against.
export function draftViewOf(draft: Draft, previous?: Draft): DraftView {
  const pages = new Map(draft.pages.map((page) => [page.path, page.content]))

  return {
    chain: draft.chain,
    draftId: draft.id,
    wiki: draft.wiki,
    base: draft.base,
    pieces: draft.files.map((file) => {
      const content = pages.get(file.path)
      return {
        path: file.path,
        kind: file.kind,
        ...(content === undefined ? {} : { content }),
        removedLineCount: file.removedLines,
      }
    }),
    // Exactly one character is dropped, the `-` the patch writes in front of every removed line.
    // Trimming a run of dashes instead would hand a removed thematic break (`----` in the patch) to
    // the user as `--`, which is the silent edit this whole path is arranged against.
    removedLines: removedLinesOf(draft.patch).map((line) => line.slice(1)),
    rounds: draft.rounds,
    reviewRounds: draft.reviewRounds,
    ...(draft.review === undefined ? {} : { review: draft.review }),
    // Omitted when there is nothing to say, the same shape as `review` above: a key present with an
    // empty list reads as "the checks ran and here they are", which is one inference too many for a
    // field whose whole job is to be noticed.
    ...(draft.checks.length === 0 ? {} : { checks: draft.checks }),
    ...(previous === undefined ? {} : { sinceLastRound: roundChangesOf(previous, draft) }),
  }
}

// The two drafts compared page by page, out of the text each of them holds.
//
// THE TEXT AND NOT THE PATCHES, although both drafts carry one. The two patches are taken against
// the same base commit, so subtracting one from the other would be a third parser of the same diff
// and would still have to diff the results; `Draft.pages` is the page as each draft leaves it,
// which is exactly the pair of texts this question is about.
//
// A page the round DELETES FROM THE WIKI is in neither list, because `Draft.pages` holds only the
// pages a draft leaves behind, and it needs no entry here: the base diff already names it as a
// removed piece with every one of its lines, which is the same fact this list would restate.
//
// A path the previous draft carried and this one does not is compared against the empty string, so
// everything it held reads as removed. That is the honest answer to "what changed since the draft
// you were holding": the page is no longer part of the draft. Whether the wiki keeps its committed
// version is the base diff's answer above, and `pieces` says whether the draft still names it.
function roundChangesOf(previous: Draft, next: Draft): RoundChange[] {
  const before = new Map(previous.pages.map((page) => [page.path, page.content]))
  const after = new Map(next.pages.map((page) => [page.path, page.content]))
  const paths = [
    ...next.pages.map((page) => page.path),
    ...previous.pages.map((page) => page.path).filter((path) => !after.has(path)),
  ]

  const changes: RoundChange[] = []
  for (const path of paths) {
    const changed = changedLines(before.get(path) ?? '', after.get(path) ?? '')
    if (changed.addedLines.length === 0 && changed.removedLines.length === 0) continue
    changes.push({ path, ...changed })
  }
  return changes
}

// How many cells of the table below are worth paying for. A wiki page is tens of lines and the
// bound is never reached in practice; it exists so that one pathological page cannot allocate a
// table the size of the process. Past it, the differing middle is reported whole, which overstates
// what changed and never understates it.
const DIFF_CELLS = 4_000_000

// A line diff, written here because this backend has none: `diff.ts` parses a patch git produced
// and cannot make one, and the two drafts being compared are two trees that were never committed
// beside each other.
function changedLines(before: string, after: string): Omit<RoundChange, 'path'> {
  const old = linesOf(before)
  const now = linesOf(after)

  // The common head and tail first, which is what a round of feedback mostly is: one paragraph
  // rewritten in a page the rest of which is untouched. It keeps the table over the part that
  // really differs, and for an unchanged page it ends the work here.
  let head = 0
  while (head < old.length && head < now.length && old[head] === now[head]) head++
  let tail = 0
  while (
    tail < old.length - head &&
    tail < now.length - head &&
    old[old.length - 1 - tail] === now[now.length - 1 - tail]
  ) {
    tail++
  }
  const removed = old.slice(head, old.length - tail)
  const added = now.slice(head, now.length - tail)
  if (removed.length === 0 || added.length === 0) {
    // One side is empty, so there is nothing to match up: this is a pure insertion or a pure
    // deletion and the table below would only confirm it.
    return { addedLines: added, removedLines: removed }
  }
  if ((removed.length + 1) * (added.length + 1) > DIFF_CELLS) {
    return { addedLines: added, removedLines: removed }
  }
  return middleDiff(removed, added)
}

// The differing middles of two pages, both non-empty, as the lines removed from the first and added
// in the second.
function middleDiff(removed: string[], added: string[]): Omit<RoundChange, 'path'> {
  // The longest common subsequence of the two middles, so a line that merely moved down the page
  // is not reported as removed and added again. Filled from the back, which is what lets the walk
  // below read the table forwards and emit the lines in page order.
  const width = added.length + 1
  const table = new Uint32Array((removed.length + 1) * width)
  for (let i = removed.length - 1; i >= 0; i--) {
    for (let j = added.length - 1; j >= 0; j--) {
      table[i * width + j] =
        removed[i] === added[j]
          ? table[(i + 1) * width + j + 1] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + j + 1])
    }
  }

  const removedLines: string[] = []
  const addedLines: string[] = []
  let i = 0
  let j = 0
  while (i < removed.length && j < added.length) {
    if (removed[i] === added[j]) {
      i++
      j++
    } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
      removedLines.push(removed[i++])
    } else {
      addedLines.push(added[j++])
    }
  }
  while (i < removed.length) removedLines.push(removed[i++])
  while (j < added.length) addedLines.push(added[j++])
  return { addedLines, removedLines }
}

// The lines of a page. The newline a text file ends with closes its last line and does not open an
// empty one, so the empty tail `split` leaves behind is dropped: without that, adding a line to a
// page reports the old last line as removed and two lines as added.
function linesOf(text: string): string[] {
  if (text === '') return []
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return lines
}
