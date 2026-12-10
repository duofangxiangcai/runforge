import type { AnswerCitation } from '../../kb/answer/answer.types'
import { parseFrontMatter, type CodePath } from '../../kb/front-matter'
import type { SearchResult } from '../../kb/kb-shape'
import { wikiDocumentId } from '../../kb/write/write-corpus'
import type { RefreshOutcome } from '../../kb/write/write-gate.service'
import type {
  CorpusPage,
  Draft,
  DraftOutcome,
  FeedbackOutcome,
  MechanicalFinding,
} from '../../kb/write/write-shapes'
import type { DocAgentOutcome, DocumentedElsewhere } from './agent-shapes'
import { systemKeyOf } from './ambiguity'
import type { Coverage } from './coverage'
import type { DeviationFinding } from './deviation'
import { foreignPages, namedPages, type AgentPage } from './pages'
import type { DocPiece } from './placement'
import type { AcknowledgedRemoval } from './ramifications'
import { topicQueryOf } from './topic-query'
import { byCodeUnit } from '../../order.util'

// The documentation agent's shared shapes and pure helpers, split out of `doc-agent.service.ts`:
// the plan a lane hands the drafting step, what the harness said about a draft, the narrowing of a
// look to a settled system, and the readings of pages and paths. Nothing here holds state or makes
// a call.

// One page the re-apply could not settle, taken off the outcome that carries it rather than
// imported from the git adapter that mints it. Nothing under `core/docs/` reaches into the write
// path's adapter, and it does not have to: the gate re-declares this on its own seam, which is the
// seam this service talks to.
export type Conflicted = Extract<RefreshOutcome, { kind: 'conflicted' }>
type Collision = Conflicted['collisions'][number]

// What the agent is told to do about one page the re-apply could not settle, per kind of
// disagreement (`WriteGateService.RefreshOutcome`'s `collisions`). THREE sentences and not one,
// because only the first of the three leaves a marker in the page: an agent told to "resolve the
// conflict markers" in a `restored` or a `held-back` page goes looking for markers that are not
// there, finds the page reads cleanly, and reports it as settled without having decided anything.
const SETTLE_COLLISION: Record<Collision['kind'], string> = {
  merged:
    'git merged the wiki version into this one and left its conflict markers in the page ' +
    '(<<<<<<<, =======, >>>>>>>). Write the page out once, keeping what both sides say where they ' +
    'say different things, and leave no marker anywhere in it.',
  restored:
    'the wiki DELETED this page while this change was being written. It is back in the tree with ' +
    'this change on it and carries no marker at all. Decide whether it should exist: keep it when ' +
    'the change still has somewhere to live, and remove it when the deletion was right.',
  'held-back':
    'this change REMOVES this page and the wiki has edited it since. The removal was not applied, ' +
    'so the page stands here exactly as the wiki now has it and carries no marker. Remove it when ' +
    'the removal still holds against the new text, and keep it when it does not.',
}

// What `author` answers when the workspace now holds the change: the notes the agent wrote beside
// it. A member with a kind of its own rather than `undefined`, because the caller now has something
// to carry forward and "nothing went wrong" is no longer the whole answer.
export interface Authored {
  kind: 'authored'
  notes: string[]
}

export const isAuthored = (answer: DocAgentOutcome | Authored): answer is Authored =>
  answer.kind === 'authored'

// What one lane hands the drafting step: the material, and what it is for.
export interface DraftPlan {
  topic: string
  direction: 'add' | 'remove'
  material: 'existing-pages' | 'user-supplied'
  pages: AgentPage[]
  // Which of `pages` are THIS CHAIN'S OWN DRAFT rather than pages the wiki holds, by path. The
  // feedback lane merges the two into one list (`mergePages`), and the prompt otherwise heads the
  // whole list "The pages as the knowledge base stored them": MEASURED on four feedback rounds out
  // of four, the notes then told the person a page "already exists in the knowledge base" that
  // reached the wiki only after the last of those rounds. Absent where every page is corpus, and on
  // a repair round, where `renderChangeSet` reads the same fact off `findings`/`reviewRefusal`.
  drafted?: readonly string[]
  notes?: string
  // Present only on the second call of a removal. It is a parameter TYPE and not a flag: only
  // `removalStep` can mint the value, so a removal draft is unreachable for a caller who never
  // received the report (`ramifications.ts`).
  removal?: AcknowledgedRemoval
  // What the mechanical checks found on the draft this plan repairs. Present only on a repair round
  // (`repaired`), and `renderChangeSet` is what puts it in front of the model.
  // A `DeviationFinding` is the same kind of fact one step earlier: `author` asks again with it when
  // the draft it was handed back deviates, before any draft exists.
  findings?: readonly (MechanicalFinding | DeviationFinding)[]
  // What the doc-review agent said when it refused the draft this plan repairs. The other half of
  // `findings`, and never set together with it: the reviewer is not asked about a draft the checks
  // already flagged.
  //
  // A READING and never an outage. `repaired` ends the loop on a draft the reviewer never read, so
  // nothing that reaches this field is a deployment fault dressed as a criticism.
  reviewRefusal?: string
  // The system the person named when the agent asked which one they meant (`UC-DOCAG-3`), on the
  // requests that asked. The search, the topic, the removal material and the code analysis are all
  // narrowed to it before a plan exists, and the authoring prompt was the last step of the request
  // that still did not know which system had been settled on: the model was handed material about
  // one system and a request naming none, so the page it wrote was about whichever system it
  // reached for. `undefined` on every request nobody had to ask.
  system?: string
  // The documentation of this topic that lives where this write path cannot write, when the draft
  // stands beside it. Present on every row whose material holds a page out of reach, which is an
  // addition placed beside one, a removal that can end the topic only where it can reach it, and a
  // draft written from an answer that cited one. An absent value is a draft that stands on its own
  // rather than beside anything.
  //
  // It is carried on the plan because it is decided where the material is decided and read where
  // the outcome is built, which are two ends of the same request. The prompt does not read it: the
  // pages themselves already say which of them carry no target (`renderChangeSet`), and a second
  // flag saying the same thing would be the two-readers-of-one-rule this package argues against.
  elsewhere?: DocumentedElsewhere
  // The sources of the answer a draft documents, for `renderChangeSet`'s own `citations` field.
  //
  // SET BY `documentAnswer` AND BY NOTHING ELSE, which is the seam being wired rather than only
  // declared: it was declared here and in `renderChangeSet`, set by neither, and the list was
  // rendered inside the supplied material instead, so one output had two declared homes and a third
  // real one. An absent value is a draft that documents no answer, and a PRESENT AND EMPTY one is
  // an answer that named no source.
  citations?: readonly AnswerCitation[]
}

// What the second ask tells the model about the first answer. The wording is deliberately about the
// SHAPE and not the content: nothing was read, so there is nothing to criticise, and the change the
// model wrote is still the change being asked for.
//
// It is built here rather than in `change-set-prompt.ts`, where the rest of this prompt lives and
// where it belongs, because that file is not this change's to edit. An `unreadable?: string` field
// on `renderChangeSet`, beside `findings` and `reviewRefusal`, is this text in the right place.
export const readerRefused = (detail: string): string =>
  [
    'Your last answer could not be read, so the change it carried was lost. The reader said:',
    detail,
    'Send the whole change set again, as one JSON object and nothing else. No sentence before the',
    'object and none after it. Anything you want to say goes in notes, inside the object, where the',
    'person who asked for this change is shown it.',
  ].join('\n')

// The harness's sentence about an authoring answer with the agent's own beside it, when the answer
// parsed far enough to carry any. ONE renderer for the two outcomes that report such an answer
// (`nothing-to-write` and `model-gave-up`): they were one kind until 2026-09-18 and this was one
// expression, and splitting the kinds is no reason to end up with two spellings of one sentence.
export const withNotes = (detail: string, notes: string[] | undefined): string =>
  notes === undefined ? detail : `${detail}; the agent said beside it: ${notes.join(' ')}`

// What the harness said about a draft, when it said anything that stops it being written. Both
// answers refuse at authorize (`write-gate.ts`: a mechanical finding one step before the review, a
// refused verdict on the verdict itself), so both are worth another round of authoring and neither
// is worth handing to a person as it stands.
//
// `undefined` is the draft that can go out. It is one function rather than two branches at the call
// site, because "is this draft worth repairing" and "what do I tell the model about it" are one
// question asked twice, and two readings of it would part company the first time a third kind of
// answer appears.
//
// A REFUSAL HERE IS NOT NECESSARILY A READING, and `repaired` is where that is settled: a review
// that never happened is refused too (`wasUnread` below), and it reaches neither the repair loop
// nor this function's caller as something the model is asked to answer.
export type HarnessAnswer = { findings: readonly MechanicalFinding[] } | { reviewRefusal: string }

export function harnessSaid(draft: Draft): HarnessAnswer | undefined {
  if (draft.checks.length > 0) return { findings: draft.checks }
  return draft.review?.kind === 'refused' ? { reviewRefusal: draft.review.detail } : undefined
}

// Whether the verdict on this draft is the reviewer's reading or the record of it never having read
// one. `write-shapes.ts` marks the second with `outage` on the refused kind, precisely so that a
// consumer switching on `kind` alone keeps refusing the draft while a consumer that has to tell the
// two apart can. This is the one place in the documentation agent that asks, and
// `write-gate.service.ts` asks the same question of the same field on its own side.
export const wasUnread = (draft: Draft): boolean =>
  draft.review?.kind === 'refused' && draft.review.outage === true

// What one round of the harness DEMANDED, as a value two rounds can be compared by. The check and
// the page, never the detail: the detail quotes the offending text, so it changes with every
// rewrite while the demand behind it is the same one. A refused review is one value, because the
// reviewer's reasons are prose and two readings of one draft rarely word them identically.
const REVIEW_DEMAND = 'the doc-review agent refused the draft'

function demandOf(answer: HarnessAnswer): string {
  return 'reviewRefusal' in answer
    ? REVIEW_DEMAND
    : answer.findings
        .map((finding) => `${finding.check} on ${finding.page}`)
        .sort(byCodeUnit)
        .join(' | ')
}

// Why the doc-review agent refused the draft that answered the mechanical checks, in its own words.
//
// ONE HALF OF THE CONTRADICTION AND NOT BOTH, which is the change: this used to carry a `check`
// string as well, joined out of `page (check): detail` over the findings of the round. The draft
// handed over in the very same payload carries those findings structured on `draft.checks`, so the
// outcome stated one check twice, in two shapes, and a front end that wanted the page or the detail
// apart had to take the joined sentence back to pieces. The reviewer's reasons are prose and have
// no other home, so they keep this one.
type Deadlock = string

// What the repair loop hands `recordDraft`: the draft it ended on, the answering round's notes, what
// the repair rounds said, and the contradiction when the loop stopped on one.
export interface Repaired {
  outcome: DraftOutcome | FeedbackOutcome
  notes: string[]
  repairs: string[]
  // Absent for every other end of the loop, which is what makes it the answer rather than a flag:
  // the loop stops on a contradiction and on nothing else, so a value here means no further round
  // would change the draft.
  deadlock?: Deadlock
}

export function deadlockOf(
  answered: readonly HarnessAnswer[],
  answer: HarnessAnswer,
): Deadlock | undefined {
  if ('reviewRefusal' in answer) return undefined
  const demand = demandOf(answer)
  const first = answered.findIndex((earlier) => demandOf(earlier) === demand)
  if (first === -1) return undefined
  const refused = answered.slice(first + 1).find((later) => 'reviewRefusal' in later)
  if (refused === undefined || !('reviewRefusal' in refused)) return undefined
  // The findings of this round are NOT returned beside it: they are `outcome.draft.checks`, and the
  // draft travels with the outcome.
  return refused.reviewRefusal
}

// The draft's pages and the wiki's, with the draft winning where both hold a path. Order matters
// only in that the draft comes first: it is what the feedback is about, and the corpus is everything
// else the agent may be asked to change.
//
// MEASURED, with the draft alone in the prompt: asked to remove two pages the corpus holds, the
// model answered "I could not read the two placeholder files (they aren't on disk here), so I'll
// base the removals on their standard placeholder content" and invented the lines it was removing.
// A removal names its lines verbatim, so a page the agent may delete is a page it has to be shown.
export function mergePages(draft: AgentPage[], corpus: AgentPage[]): AgentPage[] {
  const held = new Set(draft.map((page) => page.target?.path ?? page.documentId))
  return [...draft, ...corpus.filter((page) => !held.has(page.target?.path ?? page.documentId))]
}

// What the model is asked for when the wiki and this change disagree about a page. It is the
// `topic` of an ordinary authoring plan rather than a field of its own on the prompt, because
// `change-set-prompt.ts` is not this change's file to edit: a `collisions?: readonly Collision[]`
// there, beside `findings` and `reviewRefusal`, is this text in the right place, rendered as its own
// block instead of inside the request.
//
// The ORIGINAL request travels at the end of it. Settling a disagreement is a judgement about what
// the change was for, and a model shown two versions of a page and no reason for either one keeps
// whichever it read last.
export function settleTopic(request: string, collisions: readonly Collision[]): string {
  return [
    'Somebody committed to the wiki while this change was being written, so the change was ' +
      're-applied on the wiki as it now stands and these pages did not come back cleanly. Settle ' +
      'each of them and change nothing else: no other page, and nothing in these pages that both ' +
      'versions already agree on.',
    ...collisions.map((one) => `- ${one.path}: ${SETTLE_COLLISION[one.kind]}`),
    `The change this was written for, in the words it was asked for in: ${request}`,
  ].join('\n')
}

// The pages of a draft, in the shape the authoring prompt takes. A repair reads the text the last
// round produced, and `Draft.pages` is that text; the `documentId` is the wiki id of the path,
// which is the same spelling `wikiPages` uses, so the prompt renders one kind of page throughout.
export function pagesOfDraft(draft: Draft): AgentPage[] {
  return draft.pages.map((page) => ({
    documentId: wikiDocumentId(draft.wiki, page.path),
    title: page.path,
    url: '',
    content: page.content,
    // A drafted page is the file the agent just wrote, block and all, so its record is in its text
    // exactly as a corpus page's is (`wikiPages`). Filled here so no reader has to know which of
    // the two producers a page came from.
    facts: parseFrontMatter(page.content).facts,
    target: { wiki: draft.wiki, path: page.path },
  }))
}

// What one code read answers the lanes (`doc-agent.lanes.ts`): `CodeAnalysisOutcome` with the
// roots dropped, since nothing in the doc agent reports where the notes came from. Four kinds and
// four different next steps: draft from the notes, tell the person the code does not hold the topic
// either, tell them this deployment cannot read code at all, or tell them the reading was attempted
// and the model did not deliver. The last two were one kind until 2026-09-18, and they answer
// differently because the first sends an operator to a binding and the second sends nobody
// anywhere.
export type CodeNotes =
  | { kind: 'analyzed'; notes: string }
  | { kind: 'not-in-code'; detail: string }
  | { kind: 'unavailable'; detail: string }
  | { kind: 'model-gave-up'; detail: string }

export interface Looked {
  result: SearchResult
  coverage: Coverage
  pages: AgentPage[]
  // What the agent says about the pages it kept, from the same call that kept them. Empty unless
  // the coverage is `documented`.
  summary: string
  // Why the check could not answer, when that is not the degraded search `CANNOT_LOOK` describes.
  detail?: string
  // WHICH OF THE TWO WAYS `cannot-look` HAPPENED, because the coverage cannot say it and the reader
  // needs it. A degraded search is this deployment being unable to look (`unavailable`, an operator
  // reads it); a relevance answer nobody could read is the model not delivering (`model-gave-up`,
  // nobody is at fault). `look` sets it, and only on the `cannot-look` row: the two used to be told
  // apart by their `detail` string alone, which is to say by nothing a caller could branch on.
  cannotLook?: 'unavailable' | 'model-gave-up'
}

// The systems this deployment knows: the ones its pages record, and the repositories it is pointed
// at. Handed to the topic step rather than invented there: a candidate nothing can document is not
// a candidate, and both lists are names a person typed, one into front matter and one into
// `CODE_SEARCH_ROOTS`.
//
// OFF `AgentPage.facts` and never out of the page text. This function used to parse `page.content`,
// and on the search lane that content is the INGESTED body, which `buildDocument` strips the front
// matter out of before it chunks: the read could never find a record, for any corpus, so `known`
// was empty on every request, `readSystems` dropped every name the model listed and `ambiguityOf`
// answered `unconstrained` every time. The whole ask-back of `UC-DOCAG-3` was unreachable, and the
// spec that covered it handed the agent a body with a block in it, which no read path produces.
//
// THE PAGES COME FIRST and the repositories after them, because the pages are the ones about this
// topic and the repositories are everything else this deployment could be asked about. The order is
// what the model is shown (`renderSystems`), and it is the only say this function has: it lists, and
// `ambiguityOf` alone turns a list into a next step.
//
// Folded with `systemKeyOf`, which is the same fold `readSystems` matches the model's answer with:
// a repository checked out as `SampleApp-Core` and a page recording `sampleapp-core` are one system, and
// offering a person both spellings would be a question with one answer. The FIRST spelling wins, so
// a page's own wording is what the question shows.
export function systemsKnownTo(
  pages: readonly AgentPage[],
  repositories: readonly string[] = [],
): string[] {
  const known: string[] = []
  const seen = new Set<string>()
  const add = (raw: string): void => {
    const name = raw.trim()
    const key = systemKeyOf(name)
    if (name === '' || seen.has(key)) return
    seen.add(key)
    known.push(name)
  }
  for (const page of pages) {
    for (const path of page.facts?.codePaths ?? []) {
      add(path.repo)
    }
  }
  for (const repository of repositories) {
    add(repository)
  }
  return known
}

// Whether one page is about the settled system, read off the record it carries.
//
// A page that records NO code path stays. It names no system, so it is no evidence of another one,
// and dropping it would let a narrowing invent an absence: the corpus this deployment ingests today
// carries no record on any page (`kb-shape.ts`), so the other reading would empty every search the
// moment a system settled.
function describesSystem(page: AgentPage, system: string): boolean {
  const recorded = page.facts?.codePaths ?? []
  if (recorded.length === 0) return true
  return recorded.some((path) => systemKeyOf(path.repo) === systemKeyOf(system))
}

// The look, narrowed to the system the request settled on. `UC-DOCAG-3` continues the work "on the
// named system", and the work is made out of these pages: `topicOf` takes its name from them, the
// removal report and its editable pages come out of them, and a draft is authored against them.
//
// The coverage follows the pages, exactly as it does when the relevance check drops all of them
// (`look`): pages about another system are not documentation of this one, so a search that returned
// nothing else leaves the topic undocumented for the system the person named, and the request goes
// to the code rather than reading somebody else's page back to them.
//
// The hits are narrowed with the pages so the two cannot disagree: `locationsOf` reads the hits, and
// a removal report naming a page the draft will not touch would report a consequence nobody
// accepted. The summary is left as the relevance round wrote it, and that is a known limit rather
// than an oversight: it was written about the wider set, and rewriting it would cost a model call
// for a sentence about pages the user is no longer shown.
export function aboutSystem(looked: Looked, system?: string): Looked {
  if (system === undefined) return looked
  const kept = looked.pages.filter((page) => describesSystem(page, system))
  if (kept.length === looked.pages.length) return looked
  const ids = new Set(kept.map((page) => page.documentId))
  const hits = looked.result.hits.filter((hit) => ids.has(hit.via.documentId))
  return {
    ...looked,
    result: { ...looked.result, hits },
    pages: kept,
    coverage: kept.length > 0 ? looked.coverage : 'not-documented',
    summary: kept.length > 0 ? looked.summary : '',
  }
}

// The code paths ONE analysis reads, narrowed to the system the request settled on. Three answers,
// and the last one is what makes the answer to the question worth asking for:
//
//   * no system settled: everything the pages record, which is what this lane always sent.
//   * a system settled and a page records it: that system's paths only. A path of another
//     repository is not the system the person named, and reading it would produce notes about the
//     system they were asked to choose between and did not choose.
//   * a system settled and nothing recorded: the system itself, as a repository with no glob.
//     `repositoriesOf` resolves it by name and the analysis reads that one repository, instead of
//     falling back over every configured root. The empty glob is deliberate rather than a
//     placeholder: `globsFor` drops it, so the analysis prompt says the knowledge base records no
//     path for this repository, which is true, and no invented glob is shown as a record. A name no
//     configured root answers to lands in `unresolved` and the fall-back happens after all, which
//     is the honest end.
function codePathsFor(recorded: readonly CodePath[], system?: string): CodePath[] {
  if (system === undefined) return [...recorded]
  const mine = recorded.filter((path) => systemKeyOf(path.repo) === systemKeyOf(system))
  return mine.length > 0 ? mine : [{ repo: system, glob: '' }]
}

// What the pages in hand say about where the topic lives, narrowed the same way. ONE spelling of
// it, because two lanes ask two different questions of the same answer: `codeNotes` sends it to the
// port, and the expansion row asks whether there is anything recorded at all before it spends a
// workspace run. Two spellings would let the question and the analysis disagree about one set of
// pages.
//
// A SETTLED SYSTEM IS A RECORD here, which is `codePathsFor`'s own third answer: the person named
// the repository, so the list is never empty once they have.
export function recordedCodePaths(pages: readonly AgentPage[], system?: string): CodePath[] {
  return codePathsFor(
    pages.flatMap((page) => page.facts?.codePaths ?? []),
    system,
  )
}

// What this request is about, named the way the knowledge base already names it. The page the
// search found is the better answer than the request's own words, because a topic that is already
// documented is already spelled somewhere, and `slugOf` then lands on the page that holds it.
//
// THREE ANSWERS, and the middle one is why this function is no longer two lines. The page PATH is
// the best of them, for the reason above. The TITLE of the highest ranked page the relevance round
// kept is next, and it is the only branch a live deployment reaches today: no page carries a target
// until a source reader ingests a wiki (`pages.ts`), so the last answer below used to be the whole
// of this function in practice. MEASURED against the running deployment, on both rendered removal
// reports: the topic was the person's entire instruction sentence, "please take that copied
// material back out" and all, which then opened the decision document they read and the "The topic:"
// line of the authoring prompt.
//
// The request is the last answer and is cut to its subject first, exactly as the search query is
// (`topicQueryOf`). With no page in hand there is nothing else to name the topic by, and nothing is
// lost by shortening it: the request travels verbatim beside the topic in both places that render
// one (`renderChangeSet`'s "The request:" line, `renderRamifications`'s own first block).
export function topicOf(prompt: string, pages: readonly AgentPage[]): string {
  const target = pages.find((page) => page.target !== undefined)?.target
  if (target !== undefined) return topicOfPath(target.path)
  const named = pages.find((page) => page.title.trim() !== '')
  return named === undefined ? topicQueryOf(prompt) : named.title.trim()
}

// The refusal `UC-KNOW-7` asks for when a piece would edit a mirrored page: "the harness refuses the
// edit, and the correction goes to the original". Undefined when the page is not mirrored, or when
// the corpus holds no such page (a new page cannot be a mirror yet).
//
// `not-editable` and no new member: it is the outcome whose whole meaning is "this change has to be
// made where the page really lives, and here is that place", which is exactly the mirrored case.
// The one page it names carries the ORIGIN as its link, because that is where the person goes to
// make the correction, and no `target`, because this write path may not write it.
export function mirroredRefusal(
  runId: string,
  wiki: string,
  path: string,
  corpus: readonly CorpusPage[],
): DocAgentOutcome | undefined {
  const page = corpus.find((candidate) => candidate.wiki === wiki && candidate.path === path)
  if (page === undefined) return undefined
  const facts = parseFrontMatter(page.content).facts
  if (facts.copyState !== 'mirrored') return undefined
  const origin = facts.origin ?? ''
  const where = origin === '' ? 'its origin, which the page does not name' : origin
  return {
    kind: 'not-editable',
    runId,
    detail:
      `The page ${path} is a mirrored copy: the machine refreshes it from its origin, and ` +
      `nobody edits it here. The correction goes to the original: ${where}`,
    pages: [
      {
        documentId: wikiDocumentId(wiki, path),
        title: path,
        url: origin,
        content: page.content,
        facts,
      },
    ],
  }
}

// The documentation this write path cannot reach, in the shape both of its readers take. ONE
// builder for the refusal and for the sentence beside a draft, because they are one fact read for
// two next steps: two spellings would eventually disagree about which pages were out of reach, and
// the pages are the half a person acts on.
//
// The lead sentence is a parameter for the same reason `renderExcludedCategories` takes one: the
// two readers ask about different things, one about a change that cannot be made here and one about
// an addition placed beside it, and the list under them is the same list.
export function elsewhereOf(lead: string, pages: readonly AgentPage[]): DocumentedElsewhere {
  const foreign = foreignPages(pages)
  return { detail: `${lead}\n${namedPages(foreign)}`, pages: foreign }
}

// A page path back into the topic it names. `slugOf` is the other direction and the two meet at the
// file name, so a piece the model wrote to `guidelines/deploy-step.md` places onto that same page
// rather than beside it.
export function topicOfPath(path: string): string {
  return path
    .slice(path.lastIndexOf('/') + 1)
    .replace(/\.md$/i, '')
    .replace(/-+/g, ' ')
}

// What each overridden rule says today, keyed by the target the piece names. An absent entry is not
// a pass: it means the overridden rule is out of this repository's reach, which is the ordinary
// case for an engineering standard, and `checkDeviation` then asks the structural half only.
export function overriddenText(
  pieces: readonly DocPiece[],
  corpus: readonly CorpusPage[],
): ReadonlyMap<string, string> {
  const text = new Map<string, string>()
  for (const piece of pieces) {
    if (piece.overrides === undefined || text.has(piece.overrides)) {
      continue
    }
    const page = corpus.find((held) => held.path === piece.overrides)
    if (page) {
      text.set(piece.overrides, page.content)
    }
  }
  return text
}
