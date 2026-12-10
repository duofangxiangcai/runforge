import type { AnswerCitation } from '../../kb/answer/answer.types'
import type { ContractKbDocument } from '../../kb/kb-read'
import type { SearchHit, SearchResult } from '../../kb/kb-shape'
import type { KbReadService } from '../../kb/kb-read.service'
import { EmptyDraftError } from '../../kb/write/draft'
import { GENERAL_WIKI } from '../../kb/write/layer'
import { wikiDocumentId, type WriteCorpusPort } from '../../kb/write/write-corpus'
import type { CorpusPage, Draft, DraftOutcome, FeedbackOutcome } from '../../kb/write/write-shapes'
import { WorkspaceGoneError } from '../../kb/write/write-gate.service'
import type { RefreshOutcome, WriteGateService } from '../../kb/write/write-gate.service'
import type { TextGenerationService } from '../../textgen/textgen.service'
import {
  corpusPage as heldCorpusPage,
  docAgentGateSpy,
  type DocAgentGateSpy,
} from '../../testing/doc-agent-gate'
import { InMemoryAbandonNotices } from './abandon-notice'
import { DOC_AGENT_ACTOR } from './admission'
import { AgentNotAdmittedError } from '../../../runtime/agt/agent-not-admitted.error'
import {
  DEFAULT_MODEL_IDLE_MS,
  DEFAULT_MODEL_TIMEOUT_MS,
  UnknownProjectWikiError,
} from './doc-agent.options'
import { AnswerLane, DOCUMENT_THE_ANSWER_OFFER } from './answer'
import { CHANGE_SET_SYSTEM } from './change-set-prompt'
import { NO_CODE_ANALYSIS_DETAIL } from './code-analysis.port'
import type { CodeAnalysisPort } from './code-analysis.port'
import { DocAgentService } from './doc-agent.service'
import { REPAIR_ATTEMPTS, UNREADABLE_RETRIES } from './doc-agent.draft'
import {
  HARNESS_CONTRADICTION,
  ForeignRunError,
  NoDraftOnRunError,
  UnrelatedRunError,
} from './doc-agent.errors'
import { FURTHER_CHANGES } from './route'
import { GUIDELINE_SYSTEM } from './guideline-prompt'
import { INTENT_SYSTEM } from './intent-prompt'
import { RAMIFICATIONS_SYSTEM } from './ramifications-prompt'
import { UNREADABLE_RELEVANCE_DETAIL } from './relevance'
import { RELEVANCE_SYSTEM } from './relevance-prompt'
import { InMemoryRunStore } from './run-store'
import { SYSTEMS_SYSTEM } from './topic-prompt'
import { NodeWorkspaceFiles, type WorkspaceFilesPort } from './workspace-files'
import { ucScenario } from '../../testing/uc-scenario'

const PERSON = 'wang'
const TTL_MS = 30 * 60_000
const NOW = 1_770_000_000_000
const PAGE_PATH = 'guidelines/deploy-step.md'
const DOCUMENT = wikiDocumentId(GENERAL_WIKI, PAGE_PATH)

const hit = (): SearchHit => ({
  title: 'The deploy step',
  source: 'wiki',
  score: 0.9,
  citation: DOCUMENT,
  snippet: 'a truncated chunk of the page, which is never what the agent returns',
  via: { source: 'wiki', documentId: DOCUMENT, anchor: '', url: `https://wiki/${PAGE_PATH}` },
})

const searched = (hits: SearchHit[]): SearchResult => ({
  query: 'the deploy step',
  asOf: '2026-09-11T00:00:00.000Z',
  indexVersion: 1,
  hits,
  reranked: false,
})

// The page behind the hit, in the shape `KbReadService.getDocument` really answers: a trilingual
// title and a body keyed by language, which is what `pagesOf` reads the content out of.
const document = (): ContractKbDocument => ({
  id: DOCUMENT,
  source: 'wiki',
  contentType: 'markdown',
  sourceLang: 'en',
  title: { de: 'The deploy step', en: 'The deploy step', zh: 'The deploy step' },
  body: { en: '# Deploy\n\nthe deploy step is manual\n' },
  translations: { en: 'authoritative' },
  url: `https://wiki/${PAGE_PATH}`,
  lastModified: '2026-09-10T00:00:00.000Z',
  asOf: '2026-09-11T00:00:00.000Z',
})

const corpusPage = (path: string, content: string): CorpusPage => ({
  wiki: GENERAL_WIKI,
  path,
  layer: 'L3',
  content,
})

// One draft, with a patch that carries a removed line the `files` list only counts. `draftViewOf`
// reads the line out of the patch, so a view is distinguishable from the record it was built from.
function draftOf(id = 'draft-1'): Draft {
  return {
    chain: 'chain-1',
    id,
    wiki: GENERAL_WIKI,
    base: 'f'.repeat(40),
    patch: [
      `--- a/${PAGE_PATH}`,
      `+++ b/${PAGE_PATH}`,
      '@@ -1,2 +1,2 @@',
      '-the deploy step is manual',
      '+the deploy step runs in CI',
    ].join('\n'),
    files: [{ path: PAGE_PATH, kind: 'modified', addedLines: 1, removedLines: 1 }],
    pages: [{ path: PAGE_PATH, content: '# Deploy\n\nthe deploy step runs in CI\n' }],
    rounds: 0,
    reviewRounds: 1,
    review: { kind: 'approved' },
    class: { kind: 'free' },
    checks: [],
    capped: false,
    createdAt: '2026-09-11T00:00:00.000Z',
  }
}

// The one gate spy, recording the calls in the order they were made. Order is what three of the
// cases below are about: a question opens no chain, a removal reports before it drafts, and one
// piece of feedback is one gate call.
class GateSpy {
  readonly calls: string[] = []
  readonly opened: { wiki: string; actor: string; userPrompt?: string }[] = []
  readonly disposed: { chain: string; actor: string }[] = []
  outcome: DraftOutcome = { kind: 'drafted', draft: draftOf() }
  // One answer per call, oldest first, and the last entry answers every call after it. The repair
  // loop is the only thing that calls `draft` more than once on one chain, and a spy with a single
  // answer could not tell a loop that repaired from one that never ran.
  outcomes: DraftOutcome[] = []
  // The clones this spy is holding, which is the half of the gate the agent now reads the root out
  // of. It is a map here for the same reason the real gate has one: `rootOf` answers for a chain
  // that is open and for nothing else, so a spy that answered a fixed path would make every case
  // below pass against an agent that authored into a disposed tree.
  private readonly held = new Map<string, string>()

  // What the next `openChain` answers. A field rather than a constant, because a run can open a
  // second chain (a repeated acceptance of one offer), and a spy that answered one id for both
  // could not tell a chain that was disposed from one that was overwritten.
  nextChain = 'chain-1'

  async openChain(input: { wiki: string; actor: string; userPrompt?: string }) {
    this.calls.push('openChain')
    this.opened.push(input)
    const chain = this.nextChain
    const opened = { chain, root: `/srv/kb-write/${chain}`, base: 'f'.repeat(40) }
    this.held.set(opened.chain, opened.root)
    return opened
  }

  rootOf(chain: string): string | undefined {
    return this.held.get(chain)
  }

  async draft(): Promise<DraftOutcome> {
    this.calls.push('draft')
    return this.outcomes.length > 1 ? this.outcomes.shift()! : (this.outcomes[0] ?? this.outcome)
  }

  // What the store holds, which is what a round of feedback revises. The real gate answers the
  // stored draft here; a spy that answered nothing would send the agent down the corpus fallback and
  // the case would assert the lane it is not about.
  stored: Draft | undefined = draftOf()

  async draftOf(): Promise<Draft | undefined> {
    return this.stored
  }

  revision: FeedbackOutcome = { kind: 'revised', draft: draftOf('draft-2') }
  // What each round of feedback was handed, which is where the WORDS of the round now travel: the
  // reviewer of the revision judges every removal against the request, and a spy that only counted
  // the call could not tell a round that carried them from one that did not.
  readonly feedbacks: { chain: string; id: string; actor: string; text?: string }[] = []

  async feedback(input: {
    chain: string
    id: string
    actor: string
    text?: string
  }): Promise<FeedbackOutcome> {
    this.calls.push('feedback')
    this.feedbacks.push(input)
    return this.revision
  }

  // The configured cap, as the real gate answers it: a READ of the draft store's number. It is a
  // field here rather than the default written in twice, so a case can point it at another number
  // and prove the view carries the deployment's cap instead of `DEFAULT_FEEDBACK_CAP`.
  feedbackCap = 10

  async authorize() {
    this.calls.push('authorize')
    return { kind: 'authorized' as const, grant: 'grant-1', expiresAt: NOW + 1 }
  }

  // What the chain answers when the agent brings the wiki in before it asks for a grant. `current`
  // by default, which is the ordinary state of a wiki nobody committed to: nothing is produced and
  // the call carries on to the grant, exactly as it did before the recovery existed.
  //
  // A LIST, oldest first, with the last entry answering every call after it, for the reason `draft`
  // above keeps one: a settled conflict is two refreshes, and a spy with a single answer could not
  // tell the second one from the first.
  refreshes: RefreshOutcome[] = []
  readonly refreshed: { chain: string; actor: string }[] = []

  async refresh(input: { chain: string; actor: string }): Promise<RefreshOutcome> {
    this.calls.push('refresh')
    this.refreshed.push(input)
    const next = this.refreshes.length > 1 ? this.refreshes.shift()! : this.refreshes[0]
    return next ?? { kind: 'current', head: 'f'.repeat(40) }
  }

  async dispose(input: { chain: string; actor: string }): Promise<void> {
    this.calls.push('dispose')
    this.disposed.push(input)
    this.held.delete(input.chain)
  }
}

// A workspace that records rather than writes. It is the port `applyChangeSet` is given, so a
// service that reached for `node:fs` would leave this empty and every write case would fail.
function filesSpy() {
  const written: { path: string; content: string }[] = []
  const removed: string[] = []
  const files: WorkspaceFilesPort = {
    read: jest.fn(async (_root: string, path: string) =>
      path === PAGE_PATH ? '# Deploy\n\nthe deploy step is manual\n' : null,
    ),
    write: jest.fn(async (_root: string, path: string, content: string) => {
      written.push({ path, content })
    }),
    remove: jest.fn(async (_root: string, path: string) => {
      removed.push(path)
    }),
  }
  return { files, written, removed }
}

const CHANGE_SET = JSON.stringify({
  pieces: [{ kind: 'write', path: PAGE_PATH, content: '# Deploy\n\nthe deploy step runs in CI\n' }],
})

const RAMIFICATIONS = JSON.stringify({
  consequences: [{ path: PAGE_PATH, cost: 'nobody finds the deploy step again' }],
})

// The same finding in other words. It exists because a stub that repeats itself byte for byte mints
// the same report id twice, and a service that re-reports on the second call of a removal then
// passes every assertion a live model would fail: the id is a sha256 over the RENDERED report, so
// two readings of one removal are two reports unless one of them is read back out of the run.
const REWORDED_RAMIFICATIONS = JSON.stringify({
  consequences: [{ path: PAGE_PATH, cost: 'the deploy step is no longer findable by anyone' }],
})

interface Answers {
  intent?: string
  systems?: string
  guideline?: string
  // A LIST behaves the way `ramifications` does: one entry per authoring call, and the last entry
  // answers every call after it. It exists for the retry an unreadable answer gets
  // (`UNREADABLE_RETRIES`), where a single string could only describe a model that says the same
  // thing twice.
  changeSet?: string | string[]
  // Thrown by the authoring call instead of an answer, for the cases about a call that never reached
  // a model.
  changeSetThrows?: Error
  // The relevance judgement over the pages the search returned. The default keeps the one page the
  // fixture offers, which is what every case written before this step existed assumed silently.
  relevance?: string
  // A LIST, one entry per call, and the last entry answers every call after it. A single string
  // could only ever describe a model that says the same thing twice.
  ramifications?: string[]
}

function modelFor(answers: Answers) {
  const asked: { system: string; userText: string }[] = []
  let reported = 0
  let authored = 0
  const generate = jest.fn(async (system: string, userText: string) => {
    asked.push({ system, userText })
    if (system === INTENT_SYSTEM) {
      return answers.intent ?? '{"kind":"change","adds":true,"removes":false,"verdict":"none"}'
    }
    if (system === RELEVANCE_SYSTEM) {
      return (
        answers.relevance ??
        JSON.stringify({ documents: [DOCUMENT], summary: 'The deploy step is already written up.' })
      )
    }
    if (system === SYSTEMS_SYSTEM) return answers.systems ?? '{"candidates": []}'
    if (system === GUIDELINE_SYSTEM) return answers.guideline ?? '{"verdict": "allowed"}'
    if (system === CHANGE_SET_SYSTEM) {
      if (answers.changeSetThrows) throw answers.changeSetThrows
      const said = answers.changeSet ?? CHANGE_SET
      const list = typeof said === 'string' ? [said] : said
      return list[Math.min(authored++, list.length - 1)]
    }
    if (system === RAMIFICATIONS_SYSTEM) {
      const list = answers.ramifications ?? [RAMIFICATIONS]
      return list[Math.min(reported++, list.length - 1)]
    }
    throw new Error('the service asked a system prompt this case arranged no answer for')
  })
  return { asked, textgen: { generate } as unknown as TextGenerationService }
}

function harness(
  overrides: {
    result?: SearchResult
    answers?: Answers
    corpus?: CorpusPage[]
    // The pages the store answers for, by id. Without it every id answers the one fixture document,
    // which several cases below rely on: `pagesOf` takes the page's identity from the HIT, so a
    // document whose own id is another one is how the foreign-page cases are arranged.
    documents?: ContractKbDocument[]
    // The repositories this deployment is pointed at, by name (`DocAgentApiModule` maps them off
    // `CODE_SEARCH_ROOTS`). Empty by default, which is what every case that is not about the
    // systems step assumes.
    repositories?: string[]
    // What the answer lane answers, for the cases about the offer it makes. The text alone by
    // default and no citation event at all, which is what every case written before the offer could
    // be taken up assumed silently.
    answerText?: string
    citations?: AnswerCitation[]
    // The wiki of each project (`KB_PROJECT_WIKIS`). Absent by default: one wiki per deployment.
    projectWikis?: Record<string, string>
  } = {},
) {
  const gate = new GateSpy()
  const { textgen, asked } = modelFor(overrides.answers ?? {})
  const read = {
    searchKb: jest.fn(async () => overrides.result ?? searched([])),
    getDocument: jest.fn(
      async (id: string) => overrides.documents?.find((doc) => doc.id === id) ?? document(),
    ),
  } as unknown as KbReadService
  const corpus = {
    pages: jest.fn(async () => overrides.corpus ?? []),
    page: jest.fn(async () => undefined),
  } as unknown as WriteCorpusPort
  const answers = new AnswerLane({
    generate: async function* () {
      yield {
        type: 'token' as const,
        text: overrides.answerText ?? 'the deploy step is documented in the guidelines',
      }
      // Emitted only where a case arranged one, so the citation-free stream of
      // `TemplateAnswerGenerator` stays the default: `answer.types.ts` states that an answer whose
      // prose carries no marker emits no citation, and the material a follow-up drafts from has to
      // hold for that answer as well.
      if (overrides.citations !== undefined) {
        yield { type: 'citations' as const, citations: overrides.citations }
      }
      yield { type: 'done' as const }
    },
  } as never)
  const code: CodeAnalysisPort = {
    analyze: jest.fn(async () => ({
      kind: 'analyzed' as const,
      notes: 'the deploy step runs in CI',
      roots: ['/srv/code/ai-workbench'],
    })),
  }
  // COUNTED, not fixed. A store that answered `run-1` to every `openRun` would let a second run
  // overwrite the first in its own map, and the one defect these cases exist to catch (a call that
  // opens a run where it should have resumed one) would leave no trace at all.
  let opened = 0
  const runs = new InMemoryRunStore({ now: () => NOW, newRunId: () => `run-${++opened}` })
  const notices = new InMemoryAbandonNotices({ now: () => NOW })
  const { files, written, removed } = filesSpy()
  const service = new DocAgentService(
    gate as unknown as WriteGateService,
    corpus,
    read,
    answers,
    textgen,
    code,
    runs,
    notices,
    files,
    {
      wiki: GENERAL_WIKI,
      ...(overrides.projectWikis === undefined ? {} : { projectWikis: overrides.projectWikis }),
      runTtlMs: TTL_MS,
      modelTimeoutMs: DEFAULT_MODEL_TIMEOUT_MS,
      modelIdleMs: DEFAULT_MODEL_IDLE_MS,
      codeRepositories: overrides.repositories ?? [],
      now: () => NOW,
      newRunId: () => 'run-1',
    },
  )
  return { service, gate, read, corpus, code, runs, notices, written, removed, asked, textgen }
}

const CHANGE = {
  caller: { kind: 'page' as const, username: PERSON },
  prompt: 'document the deploy step',
  supplied: '# Deploy\n\nthe deploy step runs in CI\n',
}

// The two-call removal of `UC-DOCAG-5`, arranged so that the second call cannot pass by accident:
// the page is documented, the user calls it too long, and the model rewords its second ramifications
// answer. Same meaning, different bytes, therefore a different report id.
// The same removal over a page no wiki claims. `pagesOf` resolves `AgentPage.target` out of the
// document id, so an id outside the working wikis is a page the agent can read and cannot edit,
// which is what EVERY page of a live deployment looks like until a source reader ingests a wiki
// (`pages.ts`). The relevance answer names it, so the coverage is still `documented`: the topic is
// written up, just not anywhere this write path can change it.
const FOREIGN_DOCUMENT = 'gitlab:workbench-demo/handbook/docs/deploy-step.md'

const foreignHit = (): SearchHit => ({
  ...hit(),
  citation: FOREIGN_DOCUMENT,
  via: { ...hit().via, documentId: FOREIGN_DOCUMENT },
})

const untargetedRemovalHarness = () =>
  harness({
    result: searched([foreignHit()]),
    corpus: [corpusPage(PAGE_PATH, '# Deploy\n\nthe deploy step is manual\n')],
    answers: {
      intent: '{"kind":"change","adds":false,"removes":true,"verdict":"too-long"}',
      relevance: JSON.stringify({
        documents: [FOREIGN_DOCUMENT],
        summary: 'The deploy step is written up outside the wiki.',
      }),
      ramifications: [RAMIFICATIONS],
    },
  })

// The other half of the same deployment: the topic is documented in a source this path cannot edit
// and the person calls that documentation too thin. The addition is placed in a wiki this path DOES
// hold, beside the page it cannot change, which is the ruling of 2026-09-17.
const untargetedAdditionHarness = () =>
  harness({
    result: searched([foreignHit()]),
    corpus: [],
    answers: {
      intent: '{"kind":"change","adds":true,"removes":false,"verdict":"too-thin"}',
      relevance: JSON.stringify({
        documents: [FOREIGN_DOCUMENT],
        summary: 'The deploy step is written up outside the wiki.',
      }),
    },
  })

const removalHarness = () =>
  harness({
    result: searched([hit()]),
    corpus: [corpusPage(PAGE_PATH, '# Deploy\n\nthe deploy step is manual\n')],
    answers: {
      intent: '{"kind":"change","adds":false,"removes":true,"verdict":"too-long"}',
      ramifications: [RAMIFICATIONS, REWORDED_RAMIFICATIONS],
      changeSet: JSON.stringify({
        pieces: [{ kind: 'remove', path: PAGE_PATH, lines: ['the deploy step is manual'] }],
      }),
    },
  })

describe('the wiki a draft is written into follows the project', () => {
  const answers = { changeSet: CHANGE_SET } as never

  it('opens the chain on the wiki the request names a project for', async () => {
    const { service, gate } = harness({ answers, projectWikis: { alpha: 'alpha-wiki' } })
    await service.request({ ...CHANGE, project: 'alpha' })
    expect(gate.opened.map((o) => o.wiki)).toEqual(['alpha-wiki'])
  })

  it('keeps a request that names no project in the general wiki', async () => {
    const { service, gate } = harness({ answers, projectWikis: { alpha: 'alpha-wiki' } })
    await service.request(CHANGE)
    expect(gate.opened.map((o) => o.wiki)).toEqual([GENERAL_WIKI])
  })

  it('refuses a project with no declared wiki before any run or chain exists', async () => {
    const { service, gate, runs } = harness({ answers })
    await expect(service.request({ ...CHANGE, project: 'gamma' })).rejects.toBeInstanceOf(
      UnknownProjectWikiError,
    )
    expect(gate.opened).toEqual([])
    expect(await runs.live()).toEqual([])
  })
})

describe('DocAgentService', () => {
  it('refuses a pipeline agent before a run record exists', async () => {
    const { service, gate, read, runs } = harness()
    const outcome = await service.request({
      caller: { kind: 'pipeline-agent', username: 'station-6' },
      prompt: 'document the deploy step',
    })
    expect(outcome).toMatchObject({ kind: 'refused-caller', reason: 'pipeline-agent' })
    // No run, no chain, no workspace, no draft, and not even a search: the refusal returns before
    // the agent does anything at all (`UC-DOCAG-1`).
    expect(gate.calls).toEqual([])
    expect(read.searchKb).not.toHaveBeenCalled()
    expect(await runs.live()).toEqual([])
  })

  it('refuses a blank prompt from a caller it would otherwise admit', async () => {
    const { service, gate, runs } = harness()
    const outcome = await service.request({ caller: CHANGE.caller, prompt: '   ' })
    // `admitRequest` and not `admit`: the prompt is half of what the boundary judges, and a blank
    // one reaching `openChain` would record a chain that presents as this agent and says nothing.
    expect(outcome).toMatchObject({ kind: 'refused-caller', reason: 'blank-prompt' })
    expect(gate.calls).toEqual([])
    expect(await runs.live()).toEqual([])
  })

  it('answers a question through the answer lane and opens no chain at all', async () => {
    const { service, gate } = harness({
      answers: { intent: '{"kind":"question","adds":false,"removes":false,"verdict":"none"}' },
    })
    const outcome = await service.request({
      caller: CHANGE.caller,
      prompt: 'where is the deploy step documented?',
    })
    expect(outcome).toMatchObject({
      kind: 'answered',
      answer: 'the deploy step is documented in the guidelines',
      offer: DOCUMENT_THE_ANSWER_OFFER,
    })
    // "Then the knowledge base stays unchanged" (`UC-DOCAG-7`): the offer is a sentence, and a
    // chain opened to hold it would be the change the scenario says does not happen.
    expect(gate.calls).toEqual([])
  })

  // AND IT SPENDS NOTHING ON THE WAY THERE. The question lane used to travel through the search and
  // its relevance model call to be answered at the far end, where the routing table answers a
  // question before it reads the coverage at all: every hit was ranked, judged and dropped unread,
  // and the answer lane searches for its own material anyway.
  it('spends no search and no relevance call on a question', async () => {
    const { service, read, asked, corpus } = harness({
      result: searched([hit()]),
      answers: { intent: '{"kind":"question","adds":false,"removes":false,"verdict":"none"}' },
    })

    const outcome = await service.request({
      caller: CHANGE.caller,
      prompt: 'where is the deploy step documented?',
    })

    expect(outcome.kind).toBe('answered')
    expect(read.searchKb).not.toHaveBeenCalled()
    // One model call, the intent reading, and not one more: neither the guideline gate (a question
    // changes no documentation) nor the relevance round nor the systems step is owed anything here.
    expect(asked.map((ask) => ask.system)).toEqual([INTENT_SYSTEM])
    // And no corpus read either, which is what the systems step costs on every change request.
    expect(corpus.pages).not.toHaveBeenCalled()
  })

  // The knowledge base check, in the three ways it can end. A search that returned hits is not yet
  // a topic that is documented: `hybridSearchCandidates` ranks and cuts at `limit` with no
  // threshold, so it answers with its top N whatever was asked. `relevance.ts` carries the
  // measurement that made this step necessary.
  it('returns the existing pages with the sentence the agent wrote about them', async () => {
    const { service } = harness({
      result: searched([hit()]),
      answers: { relevance: JSON.stringify({ documents: [DOCUMENT], summary: 'It is covered.' }) },
    })

    const outcome = await service.request({
      caller: CHANGE.caller,
      prompt: 'document the deploy step',
    })

    // The pages are still there, because "the agent returns the existing documentation" is the
    // scenario's own clause. What is new is that they arrive behind an answer instead of as a pile
    // for the user to search through themselves.
    expect(outcome).toMatchObject({ kind: 'documented', summary: 'It is covered.' })
    if (outcome.kind !== 'documented') throw new Error('unreachable')
    expect(outcome.pages.map((page) => page.documentId)).toEqual([DOCUMENT])
  })

  it('drafts when the search returned pages and none of them documents the topic', async () => {
    const { service, gate } = harness({
      result: searched([hit()]),
      answers: { relevance: JSON.stringify({ documents: [], summary: '' }) },
    })

    // The request that measured the defect, in miniature: the search answers with whatever ranked
    // highest, and nothing it returned is about what was asked. Before this step the run ended here
    // with those pages and a follow-up question; now the topic is undocumented, which is the row
    // that drafts.
    const outcome = await service.request(CHANGE)

    expect(outcome.kind).toBe('drafted')
    expect(gate.calls).toContain('openChain')
  })

  it('writes nothing when the knowledge base check answers in a form nothing can read', async () => {
    const { service, gate } = harness({
      result: searched([hit()]),
      answers: { relevance: 'Neither of these pages is relevant, I think.' },
    })

    const outcome = await service.request(CHANGE)

    // Refused rather than guessed in either direction: read as "nothing is relevant" it would draft
    // a second page about a documented topic, read as "all of it is relevant" it would hand back
    // the page dump. The person is told, and can ask again.
    //
    // `model-gave-up` and not `unavailable`, which it answered until 2026-09-18. The routing step
    // is the same either way (nothing may be decided about what the knowledge base holds), and the
    // OUTCOME is not: the search ran, this deployment is healthy, and what could not be read is one
    // model answer. Reporting it as a deployment fault sent a person after a binding that is fine.
    expect(outcome).toMatchObject({ kind: 'model-gave-up', detail: UNREADABLE_RELEVANCE_DETAIL })
    expect(gate.calls).toEqual([])
  })

  // THE OTHER HALF OF THE ROW ABOVE, and the contrast is the point of having both. One routing step
  // (`cannot-look`) carries two outcomes, because what stopped the look decides who has to act: a
  // search this deployment could not run is an operator's, a relevance answer nobody could read is
  // the model's. They were one kind until 2026-09-18, and a person whose embedder was down and a
  // person whose model stumbled were sent to the same place.
  it('reports a degraded search as unavailable, so an operator is the reader', async () => {
    const { service, gate } = harness({
      result: { ...searched([hit()]), degraded: { reason: 'embedder-unavailable' } },
    })

    const outcome = await service.request(CHANGE)

    expect(outcome.kind).toBe('unavailable')
    // The sentence says what could not be done and refuses to turn it into an absence, which is the
    // half a person reads. `CANNOT_LOOK` is the service's own constant and not exported, so this
    // asserts the promise rather than the spelling.
    expect(outcome.kind === 'unavailable' && outcome.detail).toContain('could not be searched')
    expect(outcome.kind === 'unavailable' && outcome.detail).toContain(
      'not a statement that it is undocumented',
    )
    // And never a not-found: an unreadable knowledge base decides nothing about what it holds.
    expect(gate.calls).toEqual([])
  })

  it('does not ask about relevance when the search returned nothing to judge', async () => {
    const { service, asked } = harness()

    await service.request(CHANGE)

    expect(asked.map((ask) => ask.system)).not.toContain(RELEVANCE_SYSTEM)
  })

  // What the knowledge base is ASKED, as opposed to what is made of its answer. The lane searched
  // the request verbatim, and `topic-query.ts` carries the measurement that made that a blocker:
  // against the running deployment a realistic multi-sentence request returned five hits over four
  // documents and never the page it quotes, while its subject in a few words returned that page in
  // every slot.
  describe('the knowledge base is searched with a query and not with the request', () => {
    // `flow-f7-forbidden`, y2, verbatim. It was answered "I cannot find this information in the
    // knowledge base" while `guidelines/coding-guidelines` was the top hit of two of its own words.
    const TOO_LONG =
      'Our coding guidelines page in the knowledge base has become far too long: it carries a big ' +
      'block copied word for word out of the external style guide, plus a list of the old Jira ' +
      'ticket numbers the rules came from. Please take that copied material back out. What should ' +
      'stay is only the points where we really do something different.'

    it('cuts a multi-sentence request down to its subject before it searches', async () => {
      const { service, read } = harness({ result: searched([hit()]) })

      await service.request({ caller: CHANGE.caller, prompt: TOO_LONG })

      expect(read.searchKb).toHaveBeenCalledWith('coding guidelines', PERSON)
    })

    it('searches a request that is already query-sized exactly as it was typed', async () => {
      const { service, read } = harness()

      await service.request(CHANGE)

      expect(read.searchKb).toHaveBeenCalledWith(CHANGE.prompt, PERSON)
    })

    // WHAT THE TOPIC IS CALLED, which is a different question from what the search is asked. A page
    // that carries an editable target names the topic by its path; no page in a live deployment
    // carries one (`pages.ts`), so the topic fell through to the whole request, instruction clause
    // and all. MEASURED against the running deployment: both rendered removal reports opened with
    // the person's entire sentence as the subject of the decision.
    it('names the topic with the page the search kept, not with the sentence the person typed', async () => {
      const { service, asked } = harness({
        result: searched([foreignHit()]),
        answers: {
          intent: '{"kind":"change","adds":true,"removes":false,"verdict":"too-thin"}',
          relevance: JSON.stringify({
            documents: [FOREIGN_DOCUMENT],
            summary: 'The deploy step is written up outside the wiki.',
          }),
        },
      })

      const outcome = await service.request({ caller: CHANGE.caller, prompt: TOO_LONG })

      expect(outcome.kind).toBe('drafted')
      const changeSet = asked.find((ask) => ask.system === CHANGE_SET_SYSTEM)
      // The page's own title, off the document the hit points at.
      expect(changeSet?.userText).toContain('The topic: The deploy step')
      expect(changeSet?.userText).not.toContain(`The topic: ${TOO_LONG}`)
      // And nothing is lost: the request travels verbatim one line below the topic, which is where
      // the person's own words belong.
      expect(changeSet?.userText).toContain(`The request: ${TOO_LONG}`)
    })

    it('falls back to the subject of the request when the search kept no page at all', async () => {
      const { service, asked } = harness()

      const outcome = await service.request({
        caller: CHANGE.caller,
        prompt: TOO_LONG,
        supplied: '# Guidelines\n',
      })

      expect(outcome.kind).toBe('drafted')
      const changeSet = asked.find((ask) => ask.system === CHANGE_SET_SYSTEM)
      // The same cut the search query gets (`topicQueryOf`), because with no page in hand there is
      // nothing else to name the topic by and the whole instruction sentence is not a topic.
      expect(changeSet?.userText).toContain('The topic: coding guidelines')
    })

    it('judges relevance against the request itself and not against the query', async () => {
      // Only the retrieval needed shortening. What the person actually wants is in their own
      // words, and a relevance round shown four words would be judging the query.
      const { service, asked } = harness({ result: searched([hit()]) })

      await service.request({ caller: CHANGE.caller, prompt: TOO_LONG })

      const relevance = asked.find((ask) => ask.system === RELEVANCE_SYSTEM)
      expect(relevance?.userText).toContain(TOO_LONG)
    })
  })

  // The two ways the not-found row is reached. Only one of them is the knowledge base holding
  // nothing, and the sentence used to claim it for both.
  describe('the not-found sentence says which of the two happened', () => {
    const REMOVAL = {
      caller: CHANGE.caller,
      prompt: 'take the copied style guide block out of the coding guidelines page',
    }
    const REMOVES = '{"kind":"change","adds":false,"removes":true,"verdict":"none"}'

    it('says the knowledge base holds nothing when the search came back empty', async () => {
      const { service } = harness({ answers: { intent: REMOVES } })

      const outcome = await service.request(REMOVAL)

      expect(outcome).toMatchObject({ kind: 'not-found' })
      if (outcome.kind !== 'not-found') throw new Error('unreachable')
      expect(outcome.detail).toContain('I cannot find this information in the knowledge base')
    })

    it('says the search returned pages when it returned pages that were all dropped', async () => {
      const { service } = harness({
        result: searched([hit()]),
        answers: { intent: REMOVES, relevance: JSON.stringify({ documents: [], summary: '' }) },
      })

      const outcome = await service.request(REMOVAL)

      expect(outcome).toMatchObject({ kind: 'not-found' })
      if (outcome.kind !== 'not-found') throw new Error('unreachable')
      // The measured lie, in both halves: the search did return something, and the person is told
      // so rather than being told their documentation does not exist.
      expect(outcome.detail).not.toContain('I cannot find this information in the knowledge base')
      expect(outcome.detail).toContain('none of the pages it came back with is about this')
      expect(outcome.detail).toContain('not the same as the knowledge base holding nothing')
    })
  })

  // The repair loop. A draft the mechanical checks flagged is refused by the gate one step before
  // the review, so handing it to the user is handing them something they cannot authorize; and the
  // findings say exactly what is wrong, which is the one kind of criticism an agent can act on
  // without a person in between.
  describe('a mechanically flagged draft goes back to the agent', () => {
    const flagged = (): Draft => ({
      ...draftOf('draft-flagged'),
      checks: [{ check: 'ste-sentence', page: PAGE_PATH, detail: 'a sentence runs past 25 words' }],
    })

    it('re-authors with the findings and returns the repaired draft', async () => {
      const { service, gate, asked, written } = harness()
      gate.outcomes = [
        { kind: 'drafted', draft: flagged() },
        { kind: 'drafted', draft: draftOf('draft-clean') },
      ]

      const outcome = await service.request(CHANGE)

      // Two change sets and two gate drafts: the first authored, the second repaired.
      const changeSets = asked.filter((ask) => ask.system === CHANGE_SET_SYSTEM)
      expect(changeSets).toHaveLength(2)
      expect(gate.calls.filter((call) => call === 'draft')).toHaveLength(2)

      // The findings reach the model verbatim, with the page and the check that produced them. A
      // repair prompt that only said "it failed" would be a retry, not a repair.
      expect(changeSets[1].userText).toContain('a sentence runs past 25 words')
      expect(changeSets[1].userText).toContain('ste-sentence')
      expect(changeSets[1].userText).toContain(PAGE_PATH)
      // And the repair really writes again, rather than re-submitting the same tree.
      expect(written.length).toBeGreaterThan(1)

      expect(outcome).toMatchObject({ kind: 'drafted' })
      if (outcome.kind !== 'drafted') throw new Error('unreachable')
      expect(outcome.draft.draftId).toBe('draft-clean')
    })

    it('gives up after the repair attempts and hands over the findings rather than hiding them', async () => {
      const { service, gate, asked } = harness()
      gate.outcomes = [{ kind: 'drafted', draft: flagged() }]

      const outcome = await service.request(CHANGE)

      // Bounded: the first authoring plus the repair attempts, and not one more. A loop that kept
      // going would spend a model call per round against a check that is not going to pass.
      expect(asked.filter((ask) => ask.system === CHANGE_SET_SYSTEM)).toHaveLength(
        1 + REPAIR_ATTEMPTS,
      )

      // The user is told. Before this the view carried no `checks` at all, so a draft the gate had
      // already refused arrived looking like any other and failed at authorize with nothing in the
      // answer explaining why.
      expect(outcome.kind).toBe('drafted')
      if (outcome.kind !== 'drafted') throw new Error('unreachable')
      expect(outcome.draft.checks).toEqual([
        { check: 'ste-sentence', page: PAGE_PATH, detail: 'a sentence runs past 25 words' },
      ])
    })

    // MEASURED against the running backend, and it answered 500. A repair that writes the same text
    // back leaves the tree unchanged, and an unchanged tree is not a draft: `assembleDraft` raises
    // `EmptyDraftError` out of the gate. On the first draft that throw is the honest answer, because
    // there is nothing to hand over; on a repair there IS something, namely the flagged draft the
    // loop started from, so the throw must not travel past the loop.
    it('keeps the flagged draft when the repair leaves the tree unchanged', async () => {
      const { service, gate } = harness()
      gate.outcomes = [{ kind: 'drafted', draft: flagged() }]
      let drafts = 0
      gate.draft = async () => {
        gate.calls.push('draft')
        if (++drafts === 1) return { kind: 'drafted', draft: flagged() }
        throw new EmptyDraftError('this tree is unchanged, so there is no draft in it')
      }

      const outcome = await service.request(CHANGE)

      expect(outcome.kind).toBe('drafted')
      if (outcome.kind !== 'drafted') throw new Error('unreachable')
      expect(outcome.draft.draftId).toBe('draft-flagged')
      expect(outcome.draft.checks).toHaveLength(1)
    })

    // WHOSE ACCOUNT THE USER READS. A repair round answers a mechanical check, not the person, and
    // it writes about the intermediate draft it was shown. MEASURED on the running deployment: the
    // notes handed over said a page "bleibt unveraendert" while that page had changed in the round
    // the user was reading, because the repair's words had replaced the answering round's.
    const said = (note: string): string =>
      JSON.stringify({
        pieces: [
          { kind: 'write', path: PAGE_PATH, content: '# Deploy\n\nthe deploy step runs in CI\n' },
        ],
        notes: [note],
      })
    const ANSWERED = 'I left Home.md alone, it is not about the deploy step.'
    const REPAIRED = 'the sentence was already short, so I only split the second one.'

    it('keeps the notes of the round that answered, and reports the repair on its own key', async () => {
      const answers = { changeSet: [said(ANSWERED), said(REPAIRED)] }
      const { service, gate } = harness({ answers })
      gate.outcomes = [
        { kind: 'drafted', draft: flagged() },
        { kind: 'drafted', draft: draftOf('draft-clean') },
      ]

      const outcome = await service.request(CHANGE)

      expect(outcome.kind).toBe('drafted')
      if (outcome.kind !== 'drafted') throw new Error('unreachable')
      expect(outcome.draft.notes).toEqual([ANSWERED])
      expect(outcome.draft.repairNotes).toEqual([REPAIRED])
    })

    // The other half of the same rule, and the one that produced a drafted outcome contradicting
    // its own pieces: the repair's notes used to be recorded BEFORE the draft call that carries
    // them, so a repair whose draft never arrived still spoke for the draft the user was handed.
    it('lets no repair speak for a draft that never arrived', async () => {
      const answers = { changeSet: [said(ANSWERED), said(REPAIRED)] }
      const { service, gate } = harness({ answers })
      gate.outcomes = [{ kind: 'drafted', draft: flagged() }]
      let drafts = 0
      gate.draft = async () => {
        gate.calls.push('draft')
        if (++drafts === 1) return { kind: 'drafted', draft: flagged() }
        throw new EmptyDraftError('this tree is unchanged, so there is no draft in it')
      }

      const outcome = await service.request(CHANGE)

      expect(outcome.kind).toBe('drafted')
      if (outcome.kind !== 'drafted') throw new Error('unreachable')
      expect(outcome.draft.draftId).toBe('draft-flagged')
      expect(outcome.draft.notes).toEqual([ANSWERED])
      expect('repairNotes' in outcome.draft).toBe(false)
    })

    // A REFUSED REVIEW GOES BACK THE SAME WAY. The gate refuses such a draft at authorize
    // (`write-gate.ts`'s `review-refused`), and the reviewer's own two attempts cannot help: it is
    // asked the same bytes twice on purpose, because "the harness does not edit the draft between
    // attempts, since authoring is the agent's". The editing is what this loop is.
    const refused = (): Draft => ({
      ...draftOf('draft-refused'),
      review: { kind: 'refused', detail: 'the introduction repeats what the code shows plainly' },
    })

    // THE TWO ANSWERS CONTRADICTING EACH OTHER, which is the state no further round can leave: the
    // repair satisfies the machine check, the reviewer refuses what it wrote, the check asks for it
    // back, and the person is handed the flagged draft. MEASURED against the running deployment as
    // three rounds of 176 s, 130 s and 136 s that all ended unwritable, with nothing in any answer
    // saying that the two gates disagree.
    it('answers the deadlock as its own outcome when the check asks back for what the reviewer refused', async () => {
      const { service, gate } = harness()
      gate.outcomes = [
        { kind: 'drafted', draft: flagged() },
        { kind: 'drafted', draft: refused() },
        { kind: 'drafted', draft: flagged() },
      ]

      const outcome = await service.request(CHANGE)

      // ITS OWN MEMBER and not a drafted outcome with a sentence at the head of `repairNotes`. The
      // draft there looks like any other flagged one, so the one answer that says no further round
      // changes anything read as a report about a round.
      expect(outcome.kind).toBe('deadlocked')
      if (outcome.kind !== 'deadlocked') throw new Error('unreachable')
      // BOTH DEMANDS, each in the words of the party that made it, and neither of them overruled:
      // which gate gives way is the person's decision, and the outcome is what puts it to them.
      //
      // THE CHECK IS READ OFF THE DRAFT, which is the one place it lives. This used to assert an
      // `outcome.check` string joined out of the same findings, and the old expectation was wrong
      // about one thing: the draft in the same payload already carried them structured, so the
      // outcome stated one check twice and a front end had to unpick the sentence to show the page
      // and the detail apart.
      expect(outcome.draft.checks?.map((finding) => finding.check)).toEqual(['ste-sentence'])
      expect(outcome.draft.checks?.[0].detail).toContain('a sentence runs past 25 words')
      expect(outcome.review).toBe('the introduction repeats what the code shows plainly')
      expect(outcome.detail).toBe(HARNESS_CONTRADICTION)
      // The draft still goes out with its findings, because it is the work and the person can send
      // feedback on it or end the run. The contradiction is not in `repairNotes` as well: one
      // statement with two homes is two statements the day one of them is edited.
      expect(outcome.draft.draftId).toBe('draft-flagged')
      expect(outcome.draft.checks).toHaveLength(1)
      expect(outcome.draft.repairNotes).toBeUndefined()
    })

    it('says nothing about a deadlock when one check simply did not pass twice', async () => {
      const { service, gate } = harness()
      gate.outcomes = [{ kind: 'drafted', draft: flagged() }]

      const outcome = await service.request(CHANGE)

      // The same finding three times over is a repair that did not work, not two gates pulling
      // against each other, and calling it a contradiction would be a false report about the
      // reviewer, which was never even asked here.
      expect(outcome.kind).toBe('drafted')
      if (outcome.kind !== 'drafted') throw new Error('unreachable')
      expect(outcome.draft.repairNotes).toBeUndefined()
    })

    it('re-authors against a refused review and returns the approved draft', async () => {
      const { service, gate, asked } = harness()
      gate.outcomes = [
        { kind: 'drafted', draft: refused() },
        { kind: 'drafted', draft: draftOf('draft-approved') },
      ]

      const outcome = await service.request(CHANGE)

      const changeSets = asked.filter((ask) => ask.system === CHANGE_SET_SYSTEM)
      expect(changeSets).toHaveLength(2)
      // The reviewer's words reach the model verbatim. A prompt that only said "it was refused"
      // would be a retry of the thing that was refused.
      expect(changeSets[1].userText).toContain('repeats what the code shows plainly')
      expect(outcome.kind === 'drafted' && outcome.draft.draftId).toBe('draft-approved')
    })

    // AN OUTAGE IS NOT A READING. The gate marks a review that never happened as a refusal carrying
    // `outage` (a timeout, a throw, no model bound), and the loop above would otherwise send the
    // model the sentence "The doc-review agent read your last draft and refused it, for these
    // reasons" over a complaint nobody made. MEASURED: a review killed by the answer lane's 90s
    // default came back as a plain refusal and started a repair round on it.
    const unread = (): Draft => ({
      ...draftOf('draft-unread'),
      review: {
        kind: 'refused',
        outage: true,
        detail: 'the doc-review agent failed rather than answering: no result within 90000ms',
      },
    })

    it('spends no repair round on a review that never read the draft', async () => {
      const { service, gate, asked } = harness()
      gate.outcomes = [{ kind: 'drafted', draft: unread() }]

      const outcome = await service.request(CHANGE)

      // One authoring call and one draft: the same count a clean draft produces, because there is
      // nothing here for the model to answer.
      expect(asked.filter((ask) => ask.system === CHANGE_SET_SYSTEM)).toHaveLength(1)
      expect(gate.calls.filter((call) => call === 'draft')).toHaveLength(1)
      // The draft goes out rather than the request ending: asking the reviewer again is not
      // reachable from here, and throwing the authored draft away would punish it for a fault of
      // the deployment. The flag travels with it, so the person is told the draft was not read.
      expect(outcome.kind).toBe('drafted')
      if (outcome.kind !== 'drafted') throw new Error('unreachable')
      expect(outcome.draft.draftId).toBe('draft-unread')
      expect(outcome.draft.review).toMatchObject({ kind: 'refused', outage: true })
      expect(outcome.draft.repairNotes).toBeUndefined()
    })

    it('hands over the refusal when the attempts run out, with the verdict on it', async () => {
      const { service, gate, asked } = harness()
      gate.outcomes = [{ kind: 'drafted', draft: refused() }]

      const outcome = await service.request(CHANGE)

      expect(asked.filter((ask) => ask.system === CHANGE_SET_SYSTEM)).toHaveLength(
        1 + REPAIR_ATTEMPTS,
      )
      expect(outcome.kind).toBe('drafted')
      if (outcome.kind !== 'drafted') throw new Error('unreachable')
      expect(outcome.draft.review).toEqual({
        kind: 'refused',
        detail: 'the introduction repeats what the code shows plainly',
      })
      // How many readings that verdict cost, which the view did not carry before: a refusal means
      // the reviewer said no to every attempt it was given, and the number is what says so.
      expect(outcome.draft.reviewRounds).toBe(1)
    })

    it('leaves a clean draft alone and asks the model once', async () => {
      const { service, gate, asked } = harness()

      const outcome = await service.request(CHANGE)

      expect(asked.filter((ask) => ask.system === CHANGE_SET_SYSTEM)).toHaveLength(1)
      expect(gate.calls.filter((call) => call === 'draft')).toHaveLength(1)
      // A clean draft carries no `checks` key at all, so nothing in the answer suggests there were
      // findings to look at.
      expect(outcome.kind === 'drafted' && 'checks' in outcome.draft).toBe(false)
    })
  })

  // Every model call of this agent carries its budget. The streamer's own default is the answer
  // lane's 90s, and this agent writes whole pages through the same seam: MEASURED, a repair round
  // rewriting a 6.8 KB page ran past it and failed the request with a timeout.
  it('asks every model call with the configured budget', async () => {
    const { service, textgen } = harness()

    await service.request(CHANGE)

    const asked = (textgen.generate as jest.Mock).mock.calls.map((call) => call[2])
    expect(asked.length).toBeGreaterThan(1)
    // The same purpose and budget on every ask, and both halves of it. The ceiling stops a runaway;
    // the idle limit is what a page-writing call actually needs, since it streams the whole way.
    for (const call of asked) {
      expect(call).toEqual({
        purpose: 'textgen:docs-agent',
        budget: { totalMs: DEFAULT_MODEL_TIMEOUT_MS, idleMs: DEFAULT_MODEL_IDLE_MS },
      })
    }
  })

  it('opens the chain with the request prompt on it, as the service actor on the page lane', async () => {
    const { service, gate } = harness()
    await service.request(CHANGE)
    expect(gate.opened).toEqual([
      {
        wiki: GENERAL_WIKI,
        actor: DOC_AGENT_ACTOR,
        // Two different parties in one call, which is what the page lane is for: the chain is
        // opened BY the service actor and FOR the person, so the person is free to confirm their
        // own forced draft and, since the ruling of 2026-09-18, is the only one who may.
        requestedBy: CHANGE.caller.username,
        userPrompt: 'document the deploy step',
      },
    ])
  })

  it('opens the chain as the caller on the session lane, because nobody is a second party to itself', async () => {
    const { service, gate } = harness()
    await service.request({ ...CHANGE, caller: { kind: 'session', username: 'mcp-service' } })
    expect(gate.opened[0].actor).toBe('mcp-service')
  })

  it('writes the change set through the workspace port and never through fs', async () => {
    const { service, written } = harness()
    await service.request(CHANGE)
    expect(written).toEqual([
      { path: PAGE_PATH, content: '# Deploy\n\nthe deploy step runs in CI\n' },
    ])
  })

  it('returns the draft VIEW, whose removed lines come out of the patch', async () => {
    const { service } = harness()
    const outcome = await service.request(CHANGE)
    if (outcome.kind !== 'drafted') throw new Error('unreachable')
    // The record the gate answered carries the count and not the text; the line below exists only
    // in the patch, so a service that handed the raw `Draft` through could not produce it.
    expect(outcome.draft.removedLines).toEqual(['the deploy step is manual'])
    expect(outcome.draft.pieces).toEqual([
      {
        path: PAGE_PATH,
        kind: 'modified',
        content: '# Deploy\n\nthe deploy step runs in CI\n',
        removedLineCount: 1,
      },
    ])
  })

  it('reports the ramifications of a removal first, and drafts only on the acknowledged second call', async () => {
    // ONE service across both calls, which is what a removal really is: two calls of one agent on
    // one run. Two harnesses would be two agents, and the second would be asked for the report it
    // was supposed to read back.
    const { service, gate, runs, asked } = removalHarness()
    const reported = await service.request({
      caller: CHANGE.caller,
      prompt: 'drop the deploy step note',
    })
    if (reported.kind !== 'ramifications') throw new Error('unreachable')
    // `UC-DOCAG-5`: no chain, no workspace and no draft until a second call names the report.
    expect(gate.calls).toEqual([])
    expect(reported.report.consequences).toEqual([
      { path: PAGE_PATH, cost: 'nobody finds the deploy step again' },
    ])

    const drafted = await service.request({
      caller: CHANGE.caller,
      prompt: 'drop the deploy step note',
      run: reported.runId,
      acknowledgedReport: reported.report.id,
    })
    expect(drafted.kind).toBe('drafted')
    expect(gate.calls).toEqual(['openChain', 'draft'])
    // The SAME run, and the report was read off it rather than minted a second time. The model is
    // asked for the ramifications once, and its reworded second answer never reaches a report at
    // all; a service that re-reported would hash that rewording and refuse its own acknowledgement.
    expect(drafted).toMatchObject({ runId: reported.runId })
    expect(asked.filter((ask) => ask.system === RAMIFICATIONS_SYSTEM)).toHaveLength(1)
    // And no orphan is left behind. A second `openRun` here would leave the first run holding the
    // report with nobody to answer it, and `draft-lifecycle.ts` reports that to the person as
    // `request-abandoned`.
    expect((await runs.live()).map((run) => run.run)).toEqual([reported.runId])
  })

  it('opens a new run and reports again when the named run belongs to another party', async () => {
    const { service, gate, runs } = removalHarness()
    const reported = await service.request({
      caller: CHANGE.caller,
      prompt: 'drop the deploy step note',
    })
    if (reported.kind !== 'ramifications') throw new Error('unreachable')

    // A run id is a handle and never a permission (`ForeignRunError`'s own reason), so a second
    // party naming it is not refused and is not served either: they get the report, over a run of
    // their own, and the acknowledgement they carried unlocks nothing.
    const other = await service.request({
      caller: { kind: 'page', username: 'someone-else' },
      prompt: 'drop the deploy step note',
      run: reported.runId,
      acknowledgedReport: reported.report.id,
    })
    expect(other.kind).toBe('ramifications')
    expect(other).not.toMatchObject({ runId: reported.runId })
    expect(gate.calls).toEqual([])
    expect(await runs.live()).toHaveLength(2)
  })

  it('lists no location under a heading that says every one of them holds the topic', async () => {
    // A second hit the relevance round drops. The locations used to come off the RAW hits while the
    // texts came off the narrowed pages, so this page was listed as a place that holds the
    // information with "(the text of this location was not read...)" underneath it, although the
    // harness had read that text and judged the page to be about something else. MEASURED against
    // the running deployment, in both rendered reports.
    const pruned = wikiDocumentId(GENERAL_WIKI, 'guidelines/prune-section.md')
    const { service, asked } = harness({
      result: searched([hit(), alsoHit(pruned)]),
      corpus: [corpusPage(PAGE_PATH, '# Deploy\n\nthe deploy step is manual\n')],
      answers: {
        intent: '{"kind":"change","adds":false,"removes":true,"verdict":"too-long"}',
        relevance: JSON.stringify({
          documents: [DOCUMENT],
          summary: 'Only the deploy step page is about this.',
        }),
        ramifications: [RAMIFICATIONS],
      },
    })

    const reported = await service.request({
      caller: CHANGE.caller,
      prompt: 'drop the deploy step note',
    })

    expect(reported.kind).toBe('ramifications')
    const asking = asked.find((ask) => ask.system === RAMIFICATIONS_SYSTEM)
    expect(asking?.userText).toContain(DOCUMENT)
    expect(asking?.userText).not.toContain(pruned)
    // And no block saying the text was not read, which is the same fact from the other side: every
    // location the report names is one whose text the model was shown.
    expect(asking?.userText).not.toContain('was not read')
  })

  // MEASURED against the running backend: the acknowledged second call of a removal answered 500,
  // because every page of that deployment is a document no wiki claims and the change set the model
  // wrote named one of them by its document id. The two cases below are the two halves of that: the
  // removal is refused before it is reported, and an apply that refuses anyway is an outcome.
  it('answers a removal whose pages carry no editable target before it reports anything', async () => {
    const { service, gate, asked, runs } = untargetedRemovalHarness()

    const outcome = await service.request({
      caller: CHANGE.caller,
      prompt: 'drop the deploy step note',
    })

    // `not-editable` and no longer `unavailable`. The old expectation was not wrong about what
    // happened, it was wrong about who has to act: nothing here failed, the documentation exists,
    // and the person has to go and change it where it lives, which is a page they can only be sent
    // to if the outcome carries it (the ruling of 2026-09-17).
    expect(outcome.kind).toBe('not-editable')
    if (outcome.kind !== 'not-editable') throw new Error('unreachable')
    expect(outcome.detail).toContain('none of the pages behind it is one I can edit')
    // THE SOURCE AND THE PAGE, which is the whole point of telling them. The sentence names both,
    // and the pages travel as data so a front end can render the title as a link.
    expect(outcome.detail).toContain('gitlab: "The deploy step"')
    expect(outcome.detail).toContain(`https://wiki/${PAGE_PATH}`)
    expect(outcome.pages.map((page) => page.documentId)).toEqual([FOREIGN_DOCUMENT])
    // Before the report and before the chain: no clone is taken, and the ramifications call is not
    // paid for either. A report here would be an offer to remove something nothing can remove, and
    // the person would only find that out after acknowledging it.
    expect(gate.calls).toEqual([])
    expect(asked.filter((ask) => ask.system === RAMIFICATIONS_SYSTEM)).toHaveLength(0)
    // The run stays live and is not closed here, exactly as every other outcome of one call leaves
    // it: ending it belongs to the caller or to the sweep.
    expect((await runs.live()).map((run) => run.run)).toEqual([outcome.runId])
  })

  // MEASURED against the running deployment: an addition to a topic documented in the foreign
  // repository came out as a new wiki page repeating that page almost verbatim, with no link
  // between the two and no word about it in the outcome. The ruling is that it is placed rather
  // than refused, and that both halves of it are said: the draft links instead of repeating, and
  // the outcome says what the draft is beside.
  it('places an addition beside documentation it cannot edit, and says that is what it is', async () => {
    const { service } = untargetedAdditionHarness()

    const outcome = await service.request({
      caller: CHANGE.caller,
      prompt: 'the deploy step page says nothing about the second failure, add it',
      verdict: 'too-thin',
    })

    expect(outcome.kind).toBe('drafted')
    if (outcome.kind !== 'drafted') throw new Error('unreachable')
    // The work was done and not refused: a real placement in a wiki this path can address beats a
    // refusal for an addition.
    expect(outcome.draft.pieces.map((piece) => piece.path)).toEqual([PAGE_PATH])
    // And the person is told what they are looking at, with the source and the page named.
    expect(outcome.elsewhere?.detail).toContain('an addition BESIDE that documentation')
    expect(outcome.elsewhere?.detail).toContain('gitlab: "The deploy step"')
    expect(outcome.elsewhere?.pages.map((page) => page.documentId)).toEqual([FOREIGN_DOCUMENT])
  })

  it('shows the author the foreign page as a link to write beside, never as a path to write', async () => {
    const { service, asked } = untargetedAdditionHarness()

    await service.request({
      caller: CHANGE.caller,
      prompt: 'the deploy step page says nothing about the second failure, add it',
      verdict: 'too-thin',
    })

    const authoring = asked.find((ask) => ask.system === CHANGE_SET_SYSTEM)
    expect(authoring?.userText).toContain('WRITE A DELTA AND LINK')
    expect(authoring?.userText).toContain(`## The deploy step (gitlab, https://wiki/${PAGE_PATH})`)
    // The heading a page path belongs in, holding a document id, is what produced the copy and the
    // unappliable removal piece both.
    expect(authoring?.userText).not.toContain(`## ${FOREIGN_DOCUMENT}`)
    // And it is not told the topic is undocumented while the page that documents it is printed
    // underneath, which is the sentence a model reads as permission to write it up from scratch.
    expect(authoring?.userText).not.toContain('No page documents this topic yet')
  })

  it('says nothing about another source for a draft written over this wiki own pages', async () => {
    const { service } = harness({
      result: searched([hit()]),
      corpus: [corpusPage(PAGE_PATH, '# Deploy\n\nthe deploy step is manual\n')],
      answers: { intent: '{"kind":"change","adds":true,"removes":false,"verdict":"too-thin"}' },
    })
    const outcome = await service.request({
      caller: CHANGE.caller,
      prompt: 'the deploy step page is too thin',
      verdict: 'too-thin',
    })
    expect(outcome.kind).toBe('drafted')
    if (outcome.kind !== 'drafted') throw new Error('unreachable')
    expect(outcome.elsewhere).toBeUndefined()
  })

  // THE MIXED SET, which is where `elsewhere` used to fall silent. It hung on "nothing here is
  // editable", and `editable` is a `some()`: one page of this wiki beside one of another source
  // made the whole request editable, so the addition was drafted with no word about the page it
  // stands beside. It hangs on "there is a page out of reach" now.
  it('says what an addition stands beside even when one page of the set is editable', async () => {
    const { service } = harness({
      result: searched([hit(), foreignHit()]),
      corpus: [corpusPage(PAGE_PATH, '# Deploy\n\nthe deploy step is manual\n')],
      answers: {
        intent: '{"kind":"change","adds":true,"removes":false,"verdict":"too-thin"}',
        relevance: JSON.stringify({
          documents: [DOCUMENT, FOREIGN_DOCUMENT],
          summary: 'The deploy step is written up in two places.',
        }),
      },
    })

    const outcome = await service.request({
      caller: CHANGE.caller,
      prompt: 'the deploy step page says nothing about the second failure, add it',
      verdict: 'too-thin',
    })

    expect(outcome.kind).toBe('drafted')
    if (outcome.kind !== 'drafted') throw new Error('unreachable')
    expect(outcome.elsewhere?.detail).toContain('an addition BESIDE that documentation')
    // ONLY the page out of reach, never the one the draft itself edits: the list is what the person
    // has to go and open themselves.
    expect(outcome.elsewhere?.pages.map((page) => page.documentId)).toEqual([FOREIGN_DOCUMENT])
  })

  // The same set on the removal lane, where the silence costs more. The draft is made out of the
  // EDITABLE pages alone, on purpose, so a removal over a mixed set ends the topic where this path
  // can reach it and leaves it standing in the other source. A person told their removal was
  // drafted and nothing else believes it is gone.
  it('names the source a removal cannot reach when only part of the set is editable', async () => {
    const { service } = harness({
      result: searched([hit(), foreignHit()]),
      corpus: [corpusPage(PAGE_PATH, '# Deploy\n\nthe deploy step is manual\n')],
      answers: {
        intent: '{"kind":"change","adds":false,"removes":true,"verdict":"too-long"}',
        relevance: JSON.stringify({
          documents: [DOCUMENT, FOREIGN_DOCUMENT],
          summary: 'The deploy step is written up in two places.',
        }),
        ramifications: [RAMIFICATIONS],
        changeSet: JSON.stringify({
          pieces: [{ kind: 'remove', path: PAGE_PATH, lines: ['the deploy step is manual'] }],
        }),
      },
    })
    const reported = await service.request({
      caller: CHANGE.caller,
      prompt: 'drop the deploy step note',
    })
    if (reported.kind !== 'ramifications') throw new Error('unreachable')

    const drafted = await service.request({
      caller: CHANGE.caller,
      prompt: 'drop the deploy step note',
      run: reported.runId,
      acknowledgedReport: reported.report.id,
    })

    expect(drafted.kind).toBe('drafted')
    if (drafted.kind !== 'drafted') throw new Error('unreachable')
    expect(drafted.elsewhere?.detail).toContain('ends it only where I can reach it')
    expect(drafted.elsewhere?.pages.map((page) => page.documentId)).toEqual([FOREIGN_DOCUMENT])
  })

  it('answers model-gave-up and hands the clone back when the apply refuses a piece', async () => {
    const { service, gate } = harness({
      result: searched([hit()]),
      corpus: [corpusPage(PAGE_PATH, '# Deploy\n\nthe deploy step is manual\n')],
      answers: {
        intent: '{"kind":"change","adds":false,"removes":true,"verdict":"too-long"}',
        ramifications: [RAMIFICATIONS],
        // A removal of a page the workspace does not hold: `filesSpy` answers `null` for every path
        // but `PAGE_PATH`, which is what a clone that never carried the page does.
        changeSet: JSON.stringify({
          pieces: [{ kind: 'remove', path: 'billing/moved.md', lines: ['the export window'] }],
        }),
      },
    })
    const reported = await service.request({
      caller: CHANGE.caller,
      prompt: 'drop the deploy step note',
    })
    if (reported.kind !== 'ramifications') throw new Error('unreachable')

    const applied = await service.request({
      caller: CHANGE.caller,
      prompt: 'drop the deploy step note',
      run: reported.runId,
      acknowledgedReport: reported.report.id,
    })

    // `ChangeSetApplyError` used to travel out of the service, and nothing maps it: the controller
    // answered 500 for a change the agent simply could not make.
    //
    // The agent named a page the clone does not hold, which is an answer nobody could use and not a
    // fault of this installation: `model-gave-up`, so an operator is not called out to an intact
    // clone. The controller answers it 502 and never 503.
    expect(applied.kind).toBe('model-gave-up')
    if (applied.kind !== 'model-gave-up') throw new Error('unreachable')
    expect(applied.detail).toContain('billing/moved.md')
    expect(gate.calls).toEqual(['openChain', 'dispose'])
  })

  // VERIFIED on disk before the fix: a full wiki checkout was still in the workspace root long
  // after the run had been cancelled, because only the refusal branch disposed and a throw took
  // neither branch.
  it('hands the clone back when the drafting throws, and lets the throw travel', async () => {
    const { service, gate } = harness()
    gate.draft = async () => {
      gate.calls.push('draft')
      throw new EmptyDraftError('this tree is unchanged, so there is no draft in it')
    }

    await expect(service.request(CHANGE)).rejects.toBeInstanceOf(EmptyDraftError)

    expect(gate.calls).toEqual(['openChain', 'draft', 'dispose'])
    expect(gate.disposed).toEqual([{ chain: 'chain-1', actor: DOC_AGENT_ACTOR }])
  })

  it('judges a request that both adds and removes as an addition', async () => {
    const { service, gate, asked } = harness({
      answers: {
        // `intent-prompt.ts` tells the model a request can do both and `readIntent` accepts it, so
        // this is a reachable reading and not a fixture nobody could produce.
        intent: '{"kind":"change","adds":true,"removes":true,"verdict":"none"}',
        guideline: '{"verdict":"refused","detail":"the addition names a person"}',
      },
    })
    const outcome = await service.request(CHANGE)

    // `UC-DOCAG-4`: the override runs in one direction only, so the removal half of this request
    // rides free and the addition half is still judged. A direction taken off `removes` alone sends
    // the whole request into the gate's removal short-circuit, which allows it with no model call
    // at all, and the addition then reaches a draft nobody weighed against the guidelines.
    expect(asked.map((ask) => ask.system)).toContain(GUIDELINE_SYSTEM)
    expect(outcome).toMatchObject({
      kind: 'refused-guideline',
      detail: 'the addition names a person',
    })
    expect(gate.calls).toEqual([])
  })

  it('refuses against the guidelines before it spends a search on the request', async () => {
    const { service, read, asked, gate } = harness({
      result: searched([hit()]),
      answers: { guideline: '{"verdict":"refused","detail":"the addition names a person"}' },
    })

    const outcome = await service.request(CHANGE)

    // `judgeRequest` takes the text, the direction and the moment, so nothing the knowledge base
    // answers can change its verdict. Searching first spent a hybrid search and, since the
    // retrieval ranks and cuts with no threshold under it, the relevance model call on top of it,
    // and both answers were then discarded. MEASURED against the running deployment on four
    // refusals. The run is still opened, because the refusal names one.
    expect(outcome).toMatchObject({ kind: 'refused-guideline' })
    if (outcome.kind !== 'refused-guideline') throw new Error('unreachable')
    expect(outcome.runId).toBeDefined()
    expect(read.searchKb).not.toHaveBeenCalled()
    expect(asked.map((ask) => ask.system)).not.toContain(RELEVANCE_SYSTEM)
    expect(gate.calls).toEqual([])
  })

  it('still searches before it asks which system, on a request the gate allowed', async () => {
    const { service, read, asked } = harness({ result: searched([hit()]) })

    await service.request(CHANGE)

    // The other half of the order above: `systemsKnownTo` reads the pages the search returned, so
    // the search has to happen between the gate and that question rather than after both.
    expect(read.searchKb).toHaveBeenCalled()
    const systems = asked.findIndex((ask) => ask.system === SYSTEMS_SYSTEM)
    const relevance = asked.findIndex((ask) => ask.system === RELEVANCE_SYSTEM)
    expect(relevance).toBeGreaterThanOrEqual(0)
    expect(systems).toBeGreaterThan(relevance)
  })

  // The three refusals `author` can answer with, each one after the chain and its git clone are
  // already open. They are listed here together because they share one obligation: the clone is
  // this process's to give back, and a refused request that kept it leaks a working tree until the
  // sweep, or forever when the run ends by any other route.
  //
  // `refused-deviation` and `refused-placement` had no case anywhere in the repository before this
  // block, so the two outcomes existed and nothing asserted either of them.
  const REFUSALS: {
    what: string
    changeSet: string
    expected: Record<string, unknown>
  }[] = [
    {
      what: 'an unreadable change set',
      changeSet: 'I would write the page, but I cannot read the wiki.',
      // An answer that stayed unreadable across the retry is the model not delivering, so it is
      // `model-gave-up` and not `unavailable`: nothing about this deployment is unbound, and asking
      // again is a reasonable thing for the person to do.
      expected: { kind: 'model-gave-up' },
    },
    {
      what: 'a piece that lands under a different layer than it was written for',
      // Authored at an L5 path, so `placeOf` answers the table's residue `memory.md`, and that path
      // is L1 in the general wiki. Nothing downstream catches it: the forced class of `UC-KNOW-12`
      // is read off the path, so this piece would go out under L1's rule instead of the L5 it was
      // written under.
      changeSet: JSON.stringify({
        pieces: [
          { kind: 'write', path: 'notes/memory.md', content: '# Memory\n\nthe deploy notes\n' },
        ],
      }),
      expected: { kind: 'refused-placement', path: 'memory.md', authoredAs: 'L5', pathLayer: 'L1' },
    },
    {
      what: 'a declared deviation stated outside a guideline page',
      // `UC-KNOW-3`: a rule that deviates from the layer above states the deviation in its own
      // guideline page, and this one states it on an L5 note.
      changeSet: JSON.stringify({
        pieces: [
          {
            kind: 'write',
            path: 'notes/deploy-rule.md',
            content:
              '# Deploy rule\n\nOverrides: `guidelines/deploy-step.md`\n\n' +
              'The deploy step runs in CI here and is never triggered by hand.\n',
          },
        ],
      }),
      expected: { kind: 'refused-deviation' },
    },
  ]

  // UC-OPS-11: an authoring call the agent register refused never reached a model, so it is not the
  // model giving up. It is `unavailable`, the word that sends an operator to a binding, here the
  // register row.
  it('answers unavailable, not model-gave-up, when the register refuses the authoring call', async () => {
    const refused = new AgentNotAdmittedError('agent:documentation', 'core/agent:unregistered')
    const { service, gate } = harness({ answers: { changeSetThrows: refused } })
    const outcome = await service.request(CHANGE)
    expect(outcome).toMatchObject({ kind: 'unavailable', detail: refused.message })
    expect(gate.calls).toEqual(['openChain', 'dispose'])
  })

  it.each(REFUSALS)('refuses $what and gives the clone back', async ({ changeSet, expected }) => {
    const { service, gate } = harness({ answers: { changeSet } })
    const outcome = await service.request(CHANGE)

    expect(outcome).toMatchObject(expected)
    // The chain was opened before authoring and is disposed on the way out, under the party that
    // opened it: `WriteGateService.dispose` is opener-only, so a dispose under the requester would
    // be refused and leave the clone standing just the same.
    expect(gate.calls).toEqual(['openChain', 'dispose'])
    expect(gate.disposed).toEqual([{ chain: 'chain-1', actor: DOC_AGENT_ACTOR }])
  })

  // `UC-KNOW-7`: a mirrored page is machine-owned and read-only for the documentation agent, and
  // the correction goes to the original. The page is a wiki page of a wiki this path holds, so
  // nothing else in the admission or placement path tells it apart from an ordinary page.
  describe('a mirrored page', () => {
    const ORIGIN = 'https://confluence.example/pages/deploy-step'
    const MIRRORED = `---\ncopy-state: mirrored\norigin: ${ORIGIN}\n---\n# Deploy\n\nthe deploy step is manual\n`

    // Claimed here rather than in `kb/write/uc-know-7.spec.ts`, because the refusal lives in the
    // documentation agent's placement path and this file owns the harness that drives it.
    ucScenario(
      {
        uc: 'UC-KNOW-7',
        anchor: 'aa4ff428',
        scenario: 'The documentation agent cannot edit a mirrored page',
      },
      async () => {
        // "Given a mirrored page / When the documentation agent drafts an edit for it": a write
        // and a removal, since both are edits.
        const pieces = [
          { kind: 'write', path: PAGE_PATH, content: '# Deploy\n\nthe deploy step runs in CI\n' },
          { kind: 'remove', path: PAGE_PATH, lines: ['the deploy step is manual'] },
        ]
        for (const piece of pieces) {
          const { service, gate } = harness({
            corpus: [corpusPage(PAGE_PATH, MIRRORED)],
            answers: { changeSet: JSON.stringify({ pieces: [piece] }) },
          })
          const outcome = await service.request(CHANGE)

          // "Then the harness refuses the edit": nothing is drafted and the clone is given back.
          expect(outcome).toMatchObject({ kind: 'not-editable' })
          expect(gate.calls).toEqual(['openChain', 'dispose'])
          // "And the correction goes to the original": the outcome names it, as text and as the
          // link of the one page it carries.
          if (outcome.kind !== 'not-editable') throw new Error('unreachable')
          expect(outcome.detail).toContain(PAGE_PATH)
          expect(outcome.detail).toContain(ORIGIN)
          expect(outcome.pages.map((page) => page.url)).toEqual([ORIGIN])
        }
      },
    )

    it('still drafts over a migrated page, which the wiki owns', async () => {
      const migrated = MIRRORED.replace('mirrored', 'migrated')
      const { service } = harness({
        corpus: [corpusPage(PAGE_PATH, migrated)],
        answers: {
          changeSet: JSON.stringify({
            pieces: [{ kind: 'write', path: PAGE_PATH, content: migrated.replace('manual', 'CI') }],
          }),
        },
      })
      const outcome = await service.request(CHANGE)
      expect(outcome.kind).not.toBe('not-editable')
    })
  })

  // The one refusal above that is worth asking again rather than reporting. An unreadable answer
  // costs everything and says nothing: no draft, no chain, no page, and nothing written after
  // minutes of model time. MEASURED against the running backend at 105, 228, 190, 218 and 186
  // seconds, in two flows, and the answer behind the sentence was a well formed change set every
  // time.
  //
  // THE TWO CASES BELOW END ON DIFFERENT KINDS, and that is what the split of 2026-09-18 is for.
  // An answer nobody could read is `model-gave-up`; a change set that parsed and names no piece is
  // the agent reporting there is nothing to change, which is `nothing-to-write` and not a failure
  // of any kind. Both used to be `unavailable`, which told the person their deployment was broken.
  describe('an answer nobody could read', () => {
    const PROSE = 'I would write the page, but let me explain the structure first.'

    it('asks again with what the reader said, and drafts on the second answer', async () => {
      const { service, asked } = harness({ answers: { changeSet: [PROSE, CHANGE_SET] } })

      const outcome = await service.request(CHANGE)

      expect(outcome.kind).toBe('drafted')
      const authoring = asked.filter((ask) => ask.system === CHANGE_SET_SYSTEM)
      expect(authoring).toHaveLength(2)
      // The reader's OWN sentence, so the second ask names the shape that failed rather than
      // repeating the instruction the first ask already carried and the model already broke.
      expect(authoring[1]?.userText).toContain('could not be read')
      expect(authoring[1]?.userText).toContain('is not JSON carrying a "pieces" array')
      // The material is asked for again unchanged: nothing was read, so there is nothing to
      // criticise and the change being asked for has not moved.
      expect(authoring[1]?.userText).toContain(CHANGE.prompt)
    })

    it('bounds the asking and reports the last reader sentence', async () => {
      const { service, gate, asked } = harness({ answers: { changeSet: PROSE } })

      const outcome = await service.request(CHANGE)

      expect(asked.filter((ask) => ask.system === CHANGE_SET_SYSTEM)).toHaveLength(
        1 + UNREADABLE_RETRIES,
      )
      expect(outcome).toMatchObject({ kind: 'model-gave-up' })
      expect(outcome.kind === 'model-gave-up' && outcome.detail).toContain(PROSE.slice(0, 20))
      // The clone still goes back, exactly as it does for the refusals above.
      expect(gate.calls).toEqual(['openChain', 'dispose'])
    })

    // `draft-view.ts` exists so that "what the agent knew and the harness did not" reaches the
    // person who asked, and a refusal is where that is worth most: the harness is about to report
    // that nothing changed, and the agent is holding the reason.
    it('reports what the agent said beside an empty change set', async () => {
      const said = 'Every sentence you asked me to remove is already gone from the page.'
      const { service, asked } = harness({
        answers: { changeSet: JSON.stringify({ pieces: [], notes: [said] }) },
      })

      const outcome = await service.request(CHANGE)

      // NOT A FAILURE, AND THE KIND SAYS SO. The model read the material and answered that there is
      // nothing to change; the person is owed that answer and its reason, not a report that this
      // installation is broken. The controller answers it 200 for exactly that reason.
      expect(outcome).toMatchObject({ kind: 'nothing-to-write' })
      expect(outcome.kind === 'nothing-to-write' && outcome.detail).toContain('names no piece')
      expect(outcome.kind === 'nothing-to-write' && outcome.detail).toContain(said)
      // ASKED ONCE. This answer was read, and what refused it is a judgement about what it said.
      // A second ask would tell the model its readable answer was unreadable, and the only way left
      // to satisfy it would be to invent the change the agent just reported it had none of.
      expect(asked.filter((ask) => ask.system === CHANGE_SET_SYSTEM)).toHaveLength(1)
    })
  })

  it('refuses a deviation with the page and the reason a person can act on', async () => {
    const { service } = harness({
      answers: {
        changeSet: JSON.stringify({
          pieces: [
            {
              kind: 'write',
              path: 'notes/deploy-rule.md',
              content:
                '# Deploy rule\n\nOverrides: `guidelines/deploy-step.md`\n\n' +
                'The deploy step runs in CI here and is never triggered by hand.\n',
            },
          ],
        }),
      },
    })
    const outcome = await service.request(CHANGE)
    if (outcome.kind !== 'refused-deviation') throw new Error('unreachable')
    // Carried through as `checkDeviation` wrote them, never re-worded here: `UC-KNOW-3` is its own
    // outcome precisely because a page that deviates without declaring it and a page the guidelines
    // forbid are two different things to fix.
    expect(outcome.findings).toEqual([
      {
        page: 'deploy-rule.md',
        detail:
          'the page overrides "guidelines/deploy-step.md" and is placed in L5; a deviation is ' +
          'stated on its own guideline page',
      },
    ])
  })

  // L-0076: a page that overrides its own wiki's memory page is a contradiction the author can fix
  // by moving the rule, so the model is asked again with the finding before the person is told.
  describe('a guideline that overrides the wiki own memory page', () => {
    const overriding = JSON.stringify({
      pieces: [
        {
          kind: 'write',
          path: 'guidelines/deploy-step.md',
          content:
            '# Deploy step\n\nOverrides: `memory.md`\n\n' +
            'The deploy step runs in CI here and is never triggered by hand.\n',
        },
      ],
    })
    const moved = JSON.stringify({
      pieces: [
        {
          kind: 'write',
          path: 'guidelines/deploy-step.md',
          content:
            '# Deploy step\n\nThe deploy step runs in CI here and is never triggered by hand.\n',
        },
      ],
    })
    const asks = (asked: { system: string; userText: string }[]) =>
      asked.filter((ask) => ask.system === CHANGE_SET_SYSTEM)

    it('asks again with the finding, and drafts when the model moves the rule on the second ask', async () => {
      const { service, asked } = harness({ answers: { changeSet: [overriding, moved] } })
      const outcome = await service.request(CHANGE)
      expect(outcome.kind).toBe('drafted')
      const changeSets = asks(asked)
      expect(changeSets).toHaveLength(2)
      expect(changeSets[1].userText).toContain("this wiki's own memory page")
      expect(changeSets[1].userText).toContain('guidelines/deploy-step.md')
    })

    it('keeps the material pages the retry did not rewrite beside the rejected ones', async () => {
      const other = overriding.replace('guidelines/deploy-step.md', 'guidelines/other-step.md')
      const { service, asked } = harness({
        result: searched([hit()]),
        corpus: [corpusPage(PAGE_PATH, '# Deploy\n\nthe deploy step is manual\n')],
        answers: {
          intent: '{"kind":"change","adds":true,"removes":false,"verdict":"too-thin"}',
          changeSet: [other, moved],
        },
      })
      await service.request({ caller: CHANGE.caller, prompt: CHANGE.prompt })
      expect(asks(asked)[0].userText).toContain('the deploy step is manual')
      const second = asks(asked)[1].userText
      expect(second).toContain('the deploy step is manual')
      expect(second).toContain('guidelines/other-step.md')
    })

    it('refuses a page that repairs a wrong-layer override by dropping the declaration', async () => {
      const wrongLayer = JSON.stringify({
        pieces: [
          {
            kind: 'write',
            path: 'notes/deploy-rule.md',
            content:
              '# Deploy rule\n\nOverrides: `guidelines/deploy-step.md`\n\n' +
              'The deploy step runs in CI here and is never triggered by hand.\n',
          },
        ],
      })
      const laundered = wrongLayer.replace('Overrides: `guidelines/deploy-step.md`\\n\\n', '')
      expect(laundered).not.toBe(wrongLayer)
      const { service, asked } = harness({ answers: { changeSet: [wrongLayer, laundered] } })
      const outcome = await service.request(CHANGE)
      if (outcome.kind !== 'refused-deviation') throw new Error('unreachable')
      expect(outcome.findings[0].detail).toContain('no longer does')
      expect(asks(asked)).toHaveLength(1 + REPAIR_ATTEMPTS)
    })

    it('still refuses when the model is still deviating after the repair bound', async () => {
      const { service, asked, gate } = harness({ answers: { changeSet: overriding } })
      const outcome = await service.request(CHANGE)
      expect(outcome.kind).toBe('refused-deviation')
      expect(asks(asked)).toHaveLength(1 + REPAIR_ATTEMPTS)
      expect(gate.calls).toEqual(['openChain', 'dispose'])
    })
  })

  it('spends no round of its own: one piece of feedback is one gate call', async () => {
    const { service, gate } = harness()
    const drafted = await service.request(CHANGE)
    if (drafted.kind !== 'drafted') throw new Error('unreachable')
    await service.feedback({
      caller: CHANGE.caller,
      chain: drafted.draft.chain,
      id: drafted.draft.draftId,
      prompt: 'name the ticket too',
    })
    // The gate's own `feedback` delegates to its own `draft`, which is the one counter. A second
    // `draft` here would charge two rounds for one revision and halve the configured cap.
    expect(gate.calls).toEqual(['openChain', 'draft', 'feedback'])
  })

  // The reviewer of a revision judges it against the REQUEST, and every removal it reads is allowed
  // or refused on that basis (`review-prompt.ts`). The chain's stored prompt is written once at
  // `openChain` and by no later path, so a round whose words stop at this service is a round the
  // reviewer never hears about: a removal the person asked for in round three is read as a removal
  // nobody asked for.
  it('hands the gate the words of the round, so the review is judged against them', async () => {
    const { service, gate } = harness()
    const drafted = await service.request(CHANGE)
    if (drafted.kind !== 'drafted') throw new Error('unreachable')

    await service.feedback({
      caller: CHANGE.caller,
      chain: drafted.draft.chain,
      id: drafted.draft.draftId,
      prompt: 'take the exit code table back out',
      direction: 'remove',
    })

    expect(gate.feedbacks).toHaveLength(1)
    expect(gate.feedbacks[0]).toMatchObject({
      chain: drafted.draft.chain,
      id: drafted.draft.draftId,
      text: 'take the exit code table back out',
    })
  })

  // WHAT A ROUND OF FEEDBACK DOES TO THE DOCUMENTATION, which this lane could not carry at all: the
  // direction handed to `readFeedback` was derived from the code-analysis flag and both of its
  // branches ended at `add`. So a removal was judged as an addition by the gate, which costs the
  // model call `guideline-gate.ts` says a removal does not owe, and the authoring prompt told the
  // model to add beside the person's own removal sentence. MEASURED against the running deployment.
  describe('one round of feedback carries its own direction', () => {
    const roundOf = async (direction?: 'add' | 'remove') => {
      const { service, asked } = harness()
      const drafted = await service.request(CHANGE)
      if (drafted.kind !== 'drafted') throw new Error('unreachable')
      const before = asked.length
      await service.feedback({
        caller: CHANGE.caller,
        chain: drafted.draft.chain,
        id: drafted.draft.draftId,
        prompt: 'take the copied block back out',
        ...(direction === undefined ? {} : { direction }),
      })
      return asked.slice(before)
    }

    it('spends no guideline call on a removal and tells the model to remove', async () => {
      const round = await roundOf('remove')

      expect(round.map((ask) => ask.system)).not.toContain(GUIDELINE_SYSTEM)
      const changeSet = round.find((ask) => ask.system === CHANGE_SET_SYSTEM)
      expect(changeSet?.userText).toContain('Remove from the documentation.')
    })

    it('judges an addition and tells the model to add', async () => {
      const round = await roundOf('add')

      expect(round.map((ask) => ask.system)).toContain(GUIDELINE_SYSTEM)
      const changeSet = round.find((ask) => ask.system === CHANGE_SET_SYSTEM)
      expect(changeSet?.userText).toContain('Add to the documentation.')
    })

    it('reads a round that names no direction as an addition, which is the strict side', async () => {
      const round = await roundOf()

      // `readFeedback`'s own default and unchanged by this: `remove` is the value that
      // short-circuits the gate, so a caller has to name it rather than fall into it.
      expect(round.map((ask) => ask.system)).toContain(GUIDELINE_SYSTEM)
    })
  })

  // The same rule on the revision lane. A revision IS a draft: it is refused at the same place and
  // for the same reason, so a caller who sent feedback and got a flagged draft back would be in
  // exactly the position this whole loop exists to remove.
  it('repairs a revision the mechanical checks flagged, without a second feedback round', async () => {
    const { service, gate, asked } = harness()
    const drafted = await service.request(CHANGE)
    if (drafted.kind !== 'drafted') throw new Error('unreachable')
    gate.revision = {
      kind: 'revised',
      draft: {
        ...draftOf('draft-2'),
        checks: [{ check: 'ste-voice', page: PAGE_PATH, detail: 'the passive voice is used here' }],
      },
    }
    gate.outcomes = [{ kind: 'drafted', draft: draftOf('draft-3') }]

    const revised = await service.feedback({
      caller: CHANGE.caller,
      chain: drafted.draft.chain,
      id: drafted.draft.draftId,
      prompt: 'name the ticket too',
    })

    // ONE feedback call. The repair goes through `draft`, which is free while the stored draft
    // carries findings, so the repair cannot eat the round the next piece of real feedback needs.
    expect(gate.calls.filter((call) => call === 'feedback')).toHaveLength(1)
    expect(asked.filter((ask) => ask.system === CHANGE_SET_SYSTEM).at(-1)?.userText).toContain(
      'the passive voice is used here',
    )
    expect(revised.kind === 'drafted' && revised.draft.draftId).toBe('draft-3')
  })

  // What the model is shown when a user gives feedback: the draft first, then the rest of the
  // wiki. Both halves were learned the hard way. With the corpus alone the model could not see the
  // page it was revising, since the corpus is the wiki BEFORE the chain was opened and holds nothing
  // for an added page; that round ran past a five-minute budget because the model was authoring a
  // document rather than revising one. With the draft alone it could not see the pages it was told
  // to delete, and answered that it would "base the removals on their standard placeholder content".
  it('shows the model the draft it is revising and the rest of the wiki with it', async () => {
    const { service, gate, asked } = harness({ corpus: [corpusPage('other.md', '# Other\n')] })
    const drafted = await service.request(CHANGE)
    if (drafted.kind !== 'drafted') throw new Error('unreachable')
    gate.stored = draftOf()

    await service.feedback({
      caller: CHANGE.caller,
      chain: drafted.draft.chain,
      id: drafted.draft.draftId,
      prompt: 'name the ticket too',
    })

    const authored = asked.filter((ask) => ask.system === CHANGE_SET_SYSTEM).at(-1)?.userText ?? ''
    expect(authored).toContain('the deploy step runs in CI')
    expect(authored).toContain('# Other')
    // The draft comes first, because it is what the feedback is about.
    expect(authored.indexOf('the deploy step runs in CI')).toBeLessThan(authored.indexOf('# Other'))
  })

  // A model that does not finish is an outcome, not a fault of this server. MEASURED twice against
  // the running backend, at 90s and again at 300s, and both times a person was told the backend was
  // broken when what had happened is that a page did not get written.
  it('answers a model that never finishes with an outcome rather than a rejection', async () => {
    const { service, textgen } = harness()
    // Only the authoring ask fails; every other ask keeps the harness's own answer, so the request
    // really reaches the authoring step instead of ending at an earlier gate.
    const answers = textgen.generate as jest.Mock
    const real = answers.getMockImplementation()!
    answers.mockImplementation(async (system: string, userText: string) => {
      if (system === CHANGE_SET_SYSTEM) {
        throw new Error('claude CLI produced no result within 300000ms')
      }
      return real(system, userText)
    })

    const outcome = await service.request(CHANGE)

    // `model-gave-up` is the plainest case of it: the call was made, it reached the model, and the
    // clock ran out. No binding is missing, so `unavailable` (which it answered until 2026-09-18)
    // would call an operator out to an installation with nothing wrong with it. The controller
    // answers this 502 and never 503.
    expect(outcome.kind).toBe('model-gave-up')
    expect(outcome.kind === 'model-gave-up' && outcome.detail).toContain('300000ms')
  })

  // The channel, end to end. Without it the same sentence arrives in front of the JSON and the whole
  // answer is unreadable, which is how it was MEASURED: 8576 characters of change set lost to one
  // opening line about two files the model could not read.
  it('carries what the agent said beside the change through to the user', async () => {
    const { service } = harness({
      answers: {
        changeSet: JSON.stringify({
          pieces: [
            { kind: 'write', path: PAGE_PATH, content: '# Deploy\n\nthe deploy step runs in CI\n' },
          ],
          notes: ['I could not read Home.md, so I left it alone.'],
        }),
      },
    })

    const outcome = await service.request(CHANGE)

    expect(outcome.kind).toBe('drafted')
    if (outcome.kind !== 'drafted') throw new Error('unreachable')
    expect(outcome.draft.notes).toEqual(['I could not read Home.md, so I left it alone.'])
  })

  it('says nothing where the agent said nothing', async () => {
    const { service } = harness()

    const outcome = await service.request(CHANGE)

    expect(outcome.kind === 'drafted' && 'notes' in outcome.draft).toBe(false)
  })

  // What the round cost. Every drafted answer invites the user to spend the next one and said
  // nothing about the budget it comes out of, so a person on their third round could not tell
  // whether they had seven left or none.
  it('says how many feedback rounds the draft has spent', async () => {
    const { service } = harness()

    const outcome = await service.request(CHANGE)

    expect(outcome.kind === 'drafted' && outcome.draft.rounds).toBe(0)
    // AND WHAT THEY ARE SPENT AGAINST, on this draft and not only on the one that ran out. This
    // case used to assert the opposite, that a draft short of the cap carries none, and the reason
    // it gave has since been removed: the number was unreachable outside the write gate, so the
    // only way to state it was to invent a ten. `WriteGateService.feedbackCap` now reads the draft
    // store's configured number, so the pair a person needs ("spent" beside "allowed") is on every
    // drafted answer while they can still act on it.
    expect(outcome.kind === 'drafted' && outcome.draft.feedbackCap).toBe(10)
    // And nothing to compare against on the first draft of a chain: the base diff IS this round.
    expect(outcome.kind === 'drafted' && 'sinceLastRound' in outcome.draft).toBe(false)
  })

  // The number is the DEPLOYMENT'S, not a constant this package holds. A service reading
  // `DEFAULT_FEEDBACK_CAP` would pass the case above and lie in every deployment that configured
  // another cap, which is exactly the invention the write gate refuses in its own refusal text.
  it('states the cap the draft store was configured with, and never the default', async () => {
    const { service, gate } = harness()
    gate.feedbackCap = 4

    const outcome = await service.request(CHANGE)

    expect(outcome.kind === 'drafted' && outcome.draft.feedbackCap).toBe(4)
    // The rounds left are the difference, which is what the pair exists to make statable: four
    // allowed, none spent.
    expect(outcome.kind === 'drafted' && outcome.draft.rounds).toBe(0)
  })

  it('carries the cap beside the rounds on the draft that reached it', async () => {
    const { service, gate } = harness()
    gate.outcomes = [{ kind: 'capped', draft: { ...draftOf(), rounds: 10, capped: true }, cap: 10 }]

    const outcome = await service.request(CHANGE)

    expect(outcome.kind).toBe('capped')
    if (outcome.kind !== 'capped') throw new Error('unreachable')
    expect(outcome.draft.rounds).toBe(10)
    expect(outcome.draft.feedbackCap).toBe(10)
  })

  // MEASURED against the running backend: a second authenticated person named another party's run
  // id on the authorize route and was handed the single-use grant, while the same person was
  // refused on answer, feedback and cancel for that same run. A run id is a handle and never a
  // permission, and authorize was the one run-addressed write that read it as one.
  it('refuses to authorize a run another party asked for, and mints nothing for them', async () => {
    const { service, gate } = harness()
    const drafted = await service.request(CHANGE)
    if (drafted.kind !== 'drafted') throw new Error('unreachable')

    await expect(
      service.authorize({
        run: drafted.runId,
        actor: 'someone-else',
        // The route defaults this to the caller, so the stranger's own name is what the audit row
        // would have carried as the deciding person for a draft they never saw.
        confirmedBy: 'someone-else',
      }),
    ).rejects.toBeInstanceOf(ForeignRunError)
    // BEFORE the gate, so no grant exists to be leaked, and before the draft check, whose sentence
    // would tell a stranger holding an id that the run is real and is holding a draft.
    expect(gate.calls).not.toContain('authorize')

    // And the party that asked still gets through, so this is a check on the caller rather than a
    // route that now refuses everyone.
    const authorized = await service.authorize({ run: drafted.runId, actor: PERSON })
    expect(authorized).toMatchObject({ kind: 'authorized' })
    expect(gate.calls).toContain('authorize')
  })

  it('ends an expired run through the shared sweep, disposing as the recorded opener', async () => {
    const { service, gate, runs, notices } = harness()
    const drafted = await service.request(CHANGE)
    if (drafted.kind !== 'drafted') throw new Error('unreachable')

    const swept = await service.sweep(NOW + TTL_MS + 1)

    expect(swept.failed).toEqual([])
    expect(gate.disposed).toEqual([{ chain: 'chain-1', actor: DOC_AGENT_ACTOR }])
    expect(await runs.live()).toEqual([])
    // To a PERSON and not to a log: `UC-KNOW-10` asks for the end of the draft to be reported, and
    // an audit row is a record rather than a report.
    expect(await notices.inboxOf(PERSON)).toMatchObject([
      { run: 'run-1', reason: 'draft-unauthorized', userPrompt: 'document the deploy step' },
    ])
  })
})

// -------------------------------------------------------------------------------------------------
// The system a request settles on
// -------------------------------------------------------------------------------------------------
//
// `UC-DOCAG-3`, in the two halves it was broken in. The question could not be asked AT ALL, because
// the candidates were read out of the stored page text and the ingest strips the front-matter block
// before it chunks: the record was never in that text, for any corpus, so the deployment answered
// every request as though no system were known. And the answer, once it could be given, narrowed
// nothing: the resumed work was rebuilt from the prompt alone, so "the agent continues the work on
// the named system" held in the run record and nowhere else.

const CORE = 'sampleapp-core'
const FRONTEND = 'sampleapp-frontend'

const listing = (...systems: string[]): string =>
  JSON.stringify({ candidates: systems.map((system) => ({ system, why: 'it could be this one' })) })

// A page as the READ PATH really answers for it: the body carries no front matter and what the page
// declares about itself arrives on `facts`. A fixture that put the block back into the body would
// pass over a production path that can never produce one.
const declaring = (id: string, repos: string[]): ContractKbDocument => ({
  ...document(),
  id,
  facts: { codePaths: repos.map((repo) => ({ repo, glob: 'src/**' })) },
})

const alsoHit = (documentId: string): SearchHit => ({
  ...hit(),
  citation: documentId,
  via: { ...hit().via, documentId },
})

describe('the system a request settles on', () => {
  it('asks which system, off the record the store carries beside the body', async () => {
    const { service, runs } = harness({
      result: searched([hit()]),
      documents: [declaring(DOCUMENT, [CORE, FRONTEND])],
      answers: { systems: listing(CORE, FRONTEND) },
    })

    const outcome = await service.request({ caller: CHANGE.caller, prompt: 'document the login' })

    // Both names, because a question naming one would be the pick this use-case exists against,
    // dressed as a question.
    if (outcome.kind !== 'question') throw new Error(`the agent answered "${outcome.kind}"`)
    expect(outcome.question).toContain(CORE)
    expect(outcome.question).toContain(FRONTEND)
    const held = await runs.run(outcome.runId)
    expect(held?.pending?.candidates.map((c) => c.system)).toEqual([CORE, FRONTEND])
  })

  it('offers the systems the wiki records when the search found nothing at all', async () => {
    const { service, code } = harness({
      corpus: [
        corpusPage(
          PAGE_PATH,
          [
            '---',
            'code-paths:',
            `  - "${CORE}:src/**"`,
            `  - "${FRONTEND}:src/**"`,
            '---',
            '',
            '# Deploy',
            '',
          ].join('\n'),
        ),
      ],
      answers: { systems: listing(CORE, FRONTEND) },
    })

    const question = await service.request({ caller: CHANGE.caller, prompt: 'document the login' })
    if (question.kind !== 'question') throw new Error(`the agent answered "${question.kind}"`)

    const continued = await service.answerQuestion({
      run: question.runId,
      actor: PERSON,
      answer: FRONTEND,
    })

    // The answer settles the system, and the analysis reads THE ONE REPOSITORY it names instead of
    // every configured root. The glob is empty because nothing recorded one: `globsFor` drops it,
    // so the analysis is told the repository and not an invented path inside it.
    expect(continued.kind).toBe('drafted')
    expect(code.analyze).toHaveBeenCalledWith({
      topic: 'document the login',
      codePaths: [{ repo: FRONTEND, glob: '' }],
    })
  })

  // THE AUTHORING PROMPT WAS THE LAST STEP THAT DID NOT KNOW. The search, the topic, the removal
  // material and the code analysis are all narrowed to the settled system, and the change set was
  // still rendered from the prompt the person typed BEFORE the question, which names no system by
  // definition: `UC-DOCAG-3` asks for a page about the system they meant, and the model was left to
  // reach for one.
  it('names the settled system in the prompt the page is authored from', async () => {
    const { service, asked } = harness({
      corpus: [
        corpusPage(
          PAGE_PATH,
          [
            '---',
            'code-paths:',
            `  - "${CORE}:src/**"`,
            `  - "${FRONTEND}:src/**"`,
            '---',
            '',
            '# Deploy',
            '',
          ].join('\n'),
        ),
      ],
      answers: { systems: listing(CORE, FRONTEND) },
    })

    const question = await service.request({ caller: CHANGE.caller, prompt: 'document the login' })
    if (question.kind !== 'question') throw new Error(`the agent answered "${question.kind}"`)

    const continued = await service.answerQuestion({
      run: question.runId,
      actor: PERSON,
      answer: FRONTEND,
    })

    expect(continued.kind).toBe('drafted')
    const changeSets = asked.filter((ask) => ask.system === CHANGE_SET_SYSTEM)
    expect(changeSets).toHaveLength(1)
    expect(changeSets[0].userText).toContain(`The system this change is about: ${FRONTEND}`)
    // And it is the scope rather than a hint, because the model is otherwise free to read the
    // material as one system among several.
    expect(changeSets[0].userText).toContain('Write about this system only')
    // The system the person did NOT choose is nowhere in the prompt: naming it would put the
    // rejected answer back in front of the model.
    expect(changeSets[0].userText).not.toContain(CORE)
  })

  it('drops the pages about the system the person did not choose', async () => {
    const other = wikiDocumentId(GENERAL_WIKI, 'guidelines/deploy-step-core.md')
    const { service } = harness({
      result: searched([hit(), alsoHit(other)]),
      documents: [declaring(DOCUMENT, [FRONTEND]), declaring(other, [CORE])],
      answers: {
        systems: listing(CORE, FRONTEND),
        relevance: JSON.stringify({
          documents: [DOCUMENT, other],
          summary: 'Both pages cover the login.',
        }),
      },
    })

    const question = await service.request({ caller: CHANGE.caller, prompt: 'document the login' })
    if (question.kind !== 'question') throw new Error(`the agent answered "${question.kind}"`)

    const continued = await service.answerQuestion({
      run: question.runId,
      actor: PERSON,
      answer: FRONTEND,
    })

    // The work continues on the named system: a page that records another repository is not the
    // documentation of this one, and it is gone from what the person is handed back.
    if (continued.kind !== 'documented') throw new Error(`the agent answered "${continued.kind}"`)
    expect(continued.pages.map((page) => page.documentId)).toEqual([DOCUMENT])
  })

  // THE SOURCE THAT MAKES THE QUESTION REACHABLE AT ALL on a live deployment. The other two are the
  // searched pages and the wiki's own, and both are records a page makes about itself: the ingested
  // corpus declares nothing on any page (`kb-shape.ts`), so on a deployment whose wiki carries no
  // record either, `known` was empty, `readSystems` dropped every name the model listed and
  // `ambiguityOf` answered `unconstrained` on every request there was. The repositories this
  // deployment is pointed at are systems it can document whether or not anything has been written
  // about them, which is exactly the case worth asking a person about.
  it('offers the repositories this deployment is pointed at, when no page records anything', async () => {
    const { service, asked, runs } = harness({
      repositories: [CORE, FRONTEND],
      answers: { systems: listing(CORE, FRONTEND) },
    })

    const outcome = await service.request({ caller: CHANGE.caller, prompt: 'document the login' })

    if (outcome.kind !== 'question') throw new Error(`the agent answered "${outcome.kind}"`)
    expect(outcome.question).toContain(CORE)
    expect(outcome.question).toContain(FRONTEND)
    // The model is SHOWN them, which is the half that makes the answer usable: a name that is on no
    // known list is dropped by `readSystems`, so a candidate this deployment never offered could
    // not have survived to reach the question.
    const listed = asked.find((ask) => ask.system === SYSTEMS_SYSTEM)?.userText ?? ''
    expect(listed).toContain(`- ${CORE}`)
    expect(listed).toContain(`- ${FRONTEND}`)
    const held = await runs.run(outcome.runId)
    expect(held?.pending?.candidates.map((c) => c.system)).toEqual([CORE, FRONTEND])
  })

  it('offers a repository the pages already record only once, in the page spelling', async () => {
    const { service, asked } = harness({
      result: searched([hit()]),
      documents: [declaring(DOCUMENT, [CORE])],
      // The same repository as the page records it, checked out under a differently cased
      // directory name. `systemKeyOf` folds the two, which is the same fold `readSystems` matches
      // the model's answer with.
      repositories: ['SAMPLEAPP-CORE'],
      answers: { systems: listing(CORE) },
    })

    const outcome = await service.request({ caller: CHANGE.caller, prompt: 'document the login' })

    // One system known is one candidate, so the request settles rather than asking: offering a
    // person the same repository twice would be a question with one answer.
    expect(outcome.kind).not.toBe('question')
    const listed = asked.find((ask) => ask.system === SYSTEMS_SYSTEM)?.userText ?? ''
    expect(listed.split('\n').filter((line) => line.startsWith('- '))).toEqual([`- ${CORE}`])
  })

  it('keeps a page that records nothing, because it is no evidence of another system', async () => {
    const plain = wikiDocumentId(GENERAL_WIKI, 'guidelines/deploy-step-plain.md')
    const { service } = harness({
      result: searched([hit(), alsoHit(plain)]),
      documents: [declaring(DOCUMENT, [CORE, FRONTEND]), { ...document(), id: plain }],
      answers: {
        systems: listing(CORE, FRONTEND),
        relevance: JSON.stringify({
          documents: [DOCUMENT, plain],
          summary: 'Both pages cover the login.',
        }),
      },
    })

    const question = await service.request({ caller: CHANGE.caller, prompt: 'document the login' })
    if (question.kind !== 'question') throw new Error(`the agent answered "${question.kind}"`)

    const continued = await service.answerQuestion({
      run: question.runId,
      actor: PERSON,
      answer: FRONTEND,
    })

    // The corpus this deployment ingests today declares nothing on any page, so the other reading
    // would empty every search the moment a system settled.
    if (continued.kind !== 'documented') throw new Error(`the agent answered "${continued.kind}"`)
    expect(continued.pages.map((page) => page.documentId)).toEqual([DOCUMENT, plain])
  })

  // MATERIAL SURVIVES THE PAUSE. `supplied` used to be re-offered rather than remembered, and
  // because it is the switch `routeRequest` reads between "draft from what the person supplied" and
  // "go and read the code", a front end that did not send it again moved the resumed run onto the
  // other lane: the person had written the text themselves and the agent went to the repositories
  // for it. The developer ruled on 2026-09-17 that the run holds it for the life of the pause.
  it('resumes with the material the first call supplied, without it being sent again', async () => {
    const { service, asked, code } = harness({
      repositories: [CORE, FRONTEND],
      answers: { systems: listing(CORE, FRONTEND) },
    })

    const question = await service.request({
      caller: CHANGE.caller,
      prompt: 'document the login',
      supplied: 'The login times out after fifteen minutes.',
    })
    if (question.kind !== 'question') throw new Error(`the agent answered "${question.kind}"`)

    const continued = await service.answerQuestion({
      run: question.runId,
      actor: PERSON,
      answer: FRONTEND,
    })

    expect(continued.kind).toBe('drafted')
    const changeSet = asked.find((ask) => ask.system === CHANGE_SET_SYSTEM)
    expect(changeSet?.userText).toContain('What the user supplied:')
    expect(changeSet?.userText).toContain('The login times out after fifteen minutes.')
    // THE LANE, which is what the material decides here: an addition whose material is in hand does
    // not go to the code (`UC-DOCAG-2`'s third scenario reads "when the user supplies no
    // information"). A resumed run that had lost the text read every configured root instead.
    expect(code.analyze).not.toHaveBeenCalled()
  })

  it('takes the material of the answer call over the one the run holds', async () => {
    const { service, asked } = harness({
      repositories: [CORE, FRONTEND],
      answers: { systems: listing(CORE, FRONTEND) },
    })

    const question = await service.request({
      caller: CHANGE.caller,
      prompt: 'document the login',
      supplied: 'The login times out after fifteen minutes.',
    })
    if (question.kind !== 'question') throw new Error(`the agent answered "${question.kind}"`)

    const continued = await service.answerQuestion({
      run: question.runId,
      actor: PERSON,
      answer: FRONTEND,
      supplied: 'The login times out after five minutes.',
    })

    // The person can have more material by the time they answer, and the newer text is the one they
    // mean. Holding the first would document a number they have just corrected.
    expect(continued.kind).toBe('drafted')
    const changeSet = asked.find((ask) => ask.system === CHANGE_SET_SYSTEM)
    expect(changeSet?.userText).toContain('The login times out after five minutes.')
    expect(changeSet?.userText).not.toContain('fifteen minutes')
  })
})

// -------------------------------------------------------------------------------------------------
// What the code read is worth, and which rows may spend it
// -------------------------------------------------------------------------------------------------

const TOO_THIN = '{"kind":"change","adds":true,"removes":false,"verdict":"too-thin"}'
const THIN_PAGE = 'the deploy step page says nothing about the retry limit'

describe('the code lane', () => {
  it('tells the person the code holds nothing either, instead of drafting a page about that', async () => {
    const { service, gate, code } = harness()
    code.analyze = jest.fn(async () => ({
      kind: 'not-in-code' as const,
      detail: 'I read the code and did not find this topic in it. What I read: ai-workbench.',
    }))

    const outcome = await service.request({
      caller: CHANGE.caller,
      prompt: 'document the deploy step',
    })

    // The knowledge base holds nothing and the code holds nothing, so the request ends where the
    // not-found row ends and asks the same question. Drafting from an analysis that reports absence
    // is what produced a wiki page whose subject WAS the absence.
    expect(outcome).toMatchObject({ kind: 'not-found', followUp: FURTHER_CHANGES })
    if (outcome.kind !== 'not-found') throw new Error('unreachable')
    expect(outcome.detail).toContain('did not find this topic')
    // And no chain: no clone is taken for a draft nobody was ever going to be handed.
    expect(gate.calls).toEqual([])
  })

  // THE TWO WAYS THE READING DOES NOT HAPPEN, side by side, because the port tells them apart since
  // 2026-09-18 and the whole value of that is lost if this lane folds them back together. Nothing
  // is drafted either way: the notes are the only material this row has.
  it('sends an operator after a binding when this deployment cannot read code', async () => {
    const { service, gate, code } = harness()
    code.analyze = jest.fn(async () => ({
      kind: 'unavailable' as const,
      detail: NO_CODE_ANALYSIS_DETAIL,
    }))

    const outcome = await service.request({
      caller: CHANGE.caller,
      prompt: 'document the deploy step',
    })

    // The sentence names what has to be bound, which is what makes it an operator's to read.
    expect(outcome).toMatchObject({ kind: 'unavailable', detail: NO_CODE_ANALYSIS_DETAIL })
    expect(gate.calls).toEqual([])
  })

  it('reports a model that gave up as itself, and never as a deployment fault', async () => {
    const { service, gate, code } = harness()
    code.analyze = jest.fn(async () => ({
      kind: 'model-gave-up' as const,
      detail: 'the claude CLI produced no result within 600000ms',
    }))

    const outcome = await service.request({
      caller: CHANGE.caller,
      prompt: 'document the deploy step',
    })

    // The analysis was attempted, the roots are bound, and the clock ran out. Calling an operator
    // out to this installation would waste their time; asking again might simply work.
    expect(outcome).toMatchObject({ kind: 'model-gave-up' })
    expect(outcome.kind === 'model-gave-up' && outcome.detail).toContain('600000ms')
    // Not `not-found` either: nothing was read, so nothing is known about the topic in either
    // direction, and answering an absence here would document one nobody established.
    expect(gate.calls).toEqual([])
  })

  it('reads the code for a page the person calls too thin, off the record that page carries', async () => {
    const { service, code, asked } = harness({
      result: searched([hit()]),
      documents: [declaring(DOCUMENT, [CORE])],
      answers: { intent: TOO_THIN },
    })

    const outcome = await service.request({ caller: CHANGE.caller, prompt: THIN_PAGE })

    expect(outcome.kind).toBe('drafted')
    // The paths the page records, so the analysis reads the repository the knowledge base already
    // places this topic in. A person who says a page is too thin is asking for the part that is
    // missing, and the pages in hand are by definition the part that is not.
    expect(code.analyze).toHaveBeenCalledWith({
      topic: THIN_PAGE,
      codePaths: [{ repo: CORE, glob: 'src/**' }],
    })
    // And what it read reaches the author. An analysis the change-set prompt never carried is an
    // analysis nobody drafts from, which is the same defect one step later.
    const changeSet = asked.find((ask) => ask.system === CHANGE_SET_SYSTEM)
    expect(changeSet?.userText).toContain('What the code shows:')
    expect(changeSet?.userText).toContain('the deploy step runs in CI')
  })

  it('reads no code for a too-thin page that records no repository', async () => {
    const { service, code } = harness({
      result: searched([hit()]),
      answers: { intent: TOO_THIN },
    })

    const outcome = await service.request({ caller: CHANGE.caller, prompt: THIN_PAGE })

    // With nothing recorded, `repositoriesOf` falls back to every configured root, which is one
    // workspace run per repository on a row that already holds the pages it drafts from. The
    // analyze-code row pays that fall-back because notes are its only material; this one does not.
    expect(outcome.kind).toBe('drafted')
    expect(code.analyze).not.toHaveBeenCalled()
  })

  // UNLESS THE PERSON ASKS FOR IT. The record gate above is this row declining to spend an
  // unasked-for analysis, not a rule about what may be read, and on this deployment no page records
  // anything at all: without a way to ask, "the page is too thin, go and read the code" could not
  // be said on the request that starts the work. It is the same field the feedback lane already
  // takes, so saying it costs one request rather than a draft plus a round about it.
  it('reads the code for a too-thin page that records nothing when the request asks for it', async () => {
    const { service, code, asked } = harness({
      result: searched([hit()]),
      answers: { intent: TOO_THIN },
    })

    const outcome = await service.request({
      caller: CHANGE.caller,
      prompt: THIN_PAGE,
      needsCodeAnalysis: true,
    })

    expect(outcome.kind).toBe('drafted')
    // No code path recorded anywhere, so the analysis goes out with none named and the port reads
    // every configured root and says so through `fellBack`. That fall-back is what the record gate
    // exists to avoid spending unasked; here it was asked for.
    expect(code.analyze).toHaveBeenCalledWith({ topic: THIN_PAGE, codePaths: [] })
    const changeSet = asked.find((ask) => ask.system === CHANGE_SET_SYSTEM)
    expect(changeSet?.userText).toContain('What the code shows:')
  })

  it('carries the request for a code read across the question the agent asks', async () => {
    const { service, code } = harness({
      result: searched([hit()]),
      repositories: [CORE, FRONTEND],
      answers: { intent: TOO_THIN, systems: listing(CORE, FRONTEND) },
    })

    const question = await service.request({
      caller: CHANGE.caller,
      prompt: THIN_PAGE,
      needsCodeAnalysis: true,
    })
    if (question.kind !== 'question') throw new Error(`the agent answered "${question.kind}"`)

    // Re-offered with the answer, exactly as `supplied` is: the run record holds the prompt and the
    // verdict and nothing else of the request, so a field it does not hold is one the front end
    // sends again or the request loses it the moment the agent asks which system was meant.
    const continued = await service.answerQuestion({
      run: question.runId,
      actor: PERSON,
      answer: FRONTEND,
      needsCodeAnalysis: true,
    })

    expect(continued.kind).toBe('drafted')
    expect(code.analyze).toHaveBeenCalledWith({
      topic: THIN_PAGE,
      codePaths: [{ repo: FRONTEND, glob: '' }],
    })
  })

  it('reads no code for a too-thin page when the person supplied the missing part', async () => {
    const { service, code } = harness({
      result: searched([hit()]),
      documents: [declaring(DOCUMENT, [CORE])],
      answers: { intent: TOO_THIN },
    })

    const outcome = await service.request({
      caller: CHANGE.caller,
      prompt: THIN_PAGE,
      supplied: 'The retry limit is two attempts.',
    })

    // `UC-DOCAG-2`'s third scenario in the words of its own title: the code analysis runs only when
    // the user supplies no information.
    expect(outcome.kind).toBe('drafted')
    expect(code.analyze).not.toHaveBeenCalled()
  })

  it('drafts from the pages alone when this deployment cannot read code', async () => {
    const { service, code, asked } = harness({
      result: searched([hit()]),
      documents: [declaring(DOCUMENT, [CORE])],
      answers: { intent: TOO_THIN },
    })
    code.analyze = jest.fn(async () => ({
      kind: 'unavailable' as const,
      detail: 'no code analysis is bound in this deployment',
    }))

    const outcome = await service.request({ caller: CHANGE.caller, prompt: THIN_PAGE })

    // Unlike the analyze-code row, this one still holds material: the pages are what it drafts
    // from, so a deployment with no CLI writes the draft it wrote before this row read any code.
    expect(outcome.kind).toBe('drafted')
    const changeSet = asked.find((ask) => ask.system === CHANGE_SET_SYSTEM)
    expect(changeSet?.userText).not.toContain('What the code shows:')
  })
})

// -------------------------------------------------------------------------------------------------
// One request is read from one text
// -------------------------------------------------------------------------------------------------

const QUESTION_INTENT = '{"kind":"question","adds":false,"removes":false,"verdict":"none"}'
const SEPABOX = 'SepaBox moves the payment files to the bank once per night.'
const TAKE_IT_UP = 'Ja, bitte dokumentiere diese Antwort.'

const citation = (documentId: string): AnswerCitation => ({
  documentId,
  anchor: 'deploy',
  label: 'The deploy step',
  marker: 1,
})

describe('a call that continues a run', () => {
  // THE OFFER THE ANSWER LANE MAKES, TAKEN UP. It was measured twice and was wrong both times: on
  // the same run the request was read from two texts and the draft was a page asserting the
  // answered topic is undocumented, and on a fresh run the agent authored a page about the
  // confirmation sentence. The developer ruled on 2026-09-17 that the answer and its citations are
  // held on the run and the follow-up drafts from them, so this case replaces the one that asserted
  // the refusal: the refusal was the defect and not the guard, and the guard it looked like is the
  // case below, which still refuses a run holding nothing the second text can answer.
  it('drafts the answer the run holds when the person takes the offer up', async () => {
    const { service, gate, asked, read, code } = harness({
      answers: { intent: QUESTION_INTENT },
      answerText: SEPABOX,
      citations: [citation('gitlab:workbench-demo/handbook/docs/sepabox.md')],
    })
    const answered = await service.request({ caller: CHANGE.caller, prompt: 'What is SepaBox?' })
    if (answered.kind !== 'answered') throw new Error(`the agent answered "${answered.kind}"`)

    const drafted = await service.request({
      caller: CHANGE.caller,
      prompt: TAKE_IT_UP,
      run: answered.runId,
      // NAMED, and this is the change the case carries: the offer is taken up by naming the answer,
      // exactly as the second call of a removal names the report. The run id alone used to be
      // enough, which made every follow-up on this run an acceptance.
      acknowledgedAnswer: answered.answerId,
    })

    expect(drafted.kind).toBe('drafted')
    const changeSet = asked.find((ask) => ask.system === CHANGE_SET_SYSTEM)
    // THE ANSWER IS THE MATERIAL, which is the whole of the ruling: a draft that quotes the answer
    // the person was just given is what the offer promised them.
    expect(changeSet?.userText).toContain(SEPABOX)
    // And the citations travel with it, in the spelling the reader of the answer saw, so the author
    // can cite back what the answer was grounded in. Out of the prompt's own citation block now,
    // and no longer out of the material: one output, one home.
    expect(changeSet?.userText).toContain('[1] The deploy step')
    expect(changeSet?.userText).toContain('gitlab:workbench-demo/handbook/docs/sepabox.md#deploy')
    expect(changeSet?.userText).toContain('under the claim it supports')
    // ONE REQUEST FROM ONE TEXT, and the text is the question. The confirmation names no subject,
    // and reading it as one is what produced a page about the confirmation phrase.
    expect(changeSet?.userText).toContain('The request: What is SepaBox?')
    expect(changeSet?.userText).not.toContain(TAKE_IT_UP)
    expect(gate.opened[0].userPrompt).toBe('What is SepaBox?')
    // NO FRESH LOOK. The material is settled, so nothing re-reads the knowledge base, nothing reads
    // the code, and the only model calls of the second request are the guideline gate and the
    // authoring round: no second intent reading of a sentence that is not a request.
    expect(read.searchKb).not.toHaveBeenCalled()
    expect(code.analyze).not.toHaveBeenCalled()
    expect(asked.map((ask) => ask.system)).toEqual([
      INTENT_SYSTEM,
      GUIDELINE_SYSTEM,
      CHANGE_SET_SYSTEM,
    ])
  })

  it('holds the answer and its citations on the run the offer names', async () => {
    const { service, runs } = harness({
      answers: { intent: QUESTION_INTENT },
      answerText: SEPABOX,
      citations: [citation(DOCUMENT)],
    })

    const answered = await service.request({ caller: CHANGE.caller, prompt: 'What is SepaBox?' })
    if (answered.kind !== 'answered') throw new Error(`the agent answered "${answered.kind}"`)

    // The offer is a sentence about a future call, so the material that call needs has to outlive
    // this one. It is on the run and not in the caller's hands: the follow-up carries a
    // confirmation and nothing else.
    const held = await runs.run(answered.runId)
    expect(held?.answered).toEqual({
      // ONE ID, MINTED ONCE: the value the outcome hands out and the value the run is holding come
      // from one call over one text, so a "yes" quoting the first matches the second.
      id: answered.answerId,
      answer: SEPABOX,
      citations: [citation(DOCUMENT)],
    })
  })

  // POINT 1 OF THE REVIEW, and the defect it names: every follow-up naming a run that had answered
  // went into `documentAnswer`, which reads the run and drops `input.prompt` unread. A second
  // question was therefore answered with a DRAFT OF THE PREVIOUS ANSWER, with a chain, a full wiki
  // clone and minutes of model time behind it, and nothing in the outcome said the question had not
  // been read. The held answer is never cleared, so it repeated on every further call.
  it('refuses a new question on an answered run instead of quietly drafting the old answer', async () => {
    const { service, gate, runs } = harness({
      answers: { intent: QUESTION_INTENT },
      answerText: SEPABOX,
    })
    const answered = await service.request({ caller: CHANGE.caller, prompt: 'What is SepaBox?' })
    if (answered.kind !== 'answered') throw new Error(`the agent answered "${answered.kind}"`)

    await expect(
      service.request({
        caller: CHANGE.caller,
        prompt: 'And what does the PCA do with the file afterwards?',
        run: answered.runId,
      }),
    ).rejects.toBeInstanceOf(UnrelatedRunError)

    // Nothing was opened, nothing was drafted and nothing was written: the refusal arrives before
    // the chain, which is what made the old behaviour expensive as well as wrong.
    expect(gate.calls).toEqual([])
    expect((await runs.run(answered.runId))?.draft).toBeUndefined()
  })

  // The same guard from the other side: naming an answer this run is not holding is refused rather
  // than read as a fresh request. A "yes" treated as a request is the measured defect that produced
  // a page about the confirmation sentence, so the mismatch cannot fall through to the request lane.
  it('refuses an acceptance that names an answer this run is not holding', async () => {
    const { service, gate } = harness({
      answers: { intent: QUESTION_INTENT },
      answerText: SEPABOX,
    })
    const answered = await service.request({ caller: CHANGE.caller, prompt: 'What is SepaBox?' })
    if (answered.kind !== 'answered') throw new Error(`the agent answered "${answered.kind}"`)

    await expect(
      service.request({
        caller: CHANGE.caller,
        prompt: TAKE_IT_UP,
        run: answered.runId,
        acknowledgedAnswer: 'the id of some other answer',
      }),
    ).rejects.toBeInstanceOf(UnrelatedRunError)
    expect(gate.calls).toEqual([])
  })

  // POINT 2 OF THE REVIEW. `holdDraft` replaces one pointer, and `dispose` and `sweepRuns` both read
  // that one field, so a second chain recorded over a first left the first unreachable in every
  // direction: its clone stayed on disk forever and its draft could be neither authorized nor
  // disposed. VERIFIED on disk for the neighbouring leak this one arrives beside.
  //
  // IT USED TO SEND ONE ACCEPTANCE TWICE, and that half of the old case was the defect rather than
  // the guard: one answer is documented once, so the second acceptance no longer opens a chain at
  // all (the case below). The fact this case is about is unchanged and is reached the way a second
  // chain on one run is still reachable, by asking for the same change again on the same run.
  it('ends the chain a second draft on one run replaces, so no clone is orphaned', async () => {
    const { service, gate, runs } = harness()
    const first = await service.request(CHANGE)
    if (first.kind !== 'drafted') throw new Error(`the agent answered "${first.kind}"`)

    // The same request again, on the run it is already holding: `requireOneRequest` lets it through
    // because the two texts ARE one text, and the work is done again. The gate answers a second
    // chain id for it.
    gate.nextChain = 'chain-2'
    const second = await service.request({ ...CHANGE, run: first.runId })

    expect(second.kind).toBe('drafted')
    expect(gate.disposed).toEqual([{ chain: 'chain-1', actor: DOC_AGENT_ACTOR }])
    // And the run points at the live one, which is the chain the person can now authorize.
    expect((await runs.run(first.runId))?.draft?.chain).toBe('chain-2')
  })

  // THE SAME ACCEPTANCE TWICE IS ONE ACCEPTANCE. MEASURED against the running deployment: the
  // identical body answered `drafted` twice, after 192 and 263 seconds, in two chains, with two
  // different file names ('zugferd.md' and 'zugferd-e-rechnung.md') and two different code-path
  // records. The second call disposed the chain of the first, so the draft the person was reading
  // was gone and an authorization naming its id could write nothing, and no field of the second
  // outcome said so. The call is longer than an ordinary client timeout, so this retry is the
  // normal failure mode.
  it('hands the same draft back when one answer is accepted twice, and opens no second chain', async () => {
    const { service, gate, runs, asked } = harness({
      answers: { intent: QUESTION_INTENT },
      answerText: SEPABOX,
    })
    const answered = await service.request({ caller: CHANGE.caller, prompt: 'What is SepaBox?' })
    if (answered.kind !== 'answered') throw new Error(`the agent answered "${answered.kind}"`)
    const take = {
      caller: CHANGE.caller,
      prompt: TAKE_IT_UP,
      run: answered.runId,
      acknowledgedAnswer: answered.answerId,
    }
    const first = await service.request(take)
    if (first.kind !== 'drafted') throw new Error(`the agent answered "${first.kind}"`)
    const spent = asked.length
    gate.nextChain = 'chain-2'

    const again = await service.request(take)

    // The same answer to the same call, which is what a retry of a POST is owed.
    expect(again).toEqual(first)
    // And nothing was spent on it: no second chain, no second authoring round, no disposal of the
    // draft the person is holding, and the run still points at it.
    expect(gate.calls.filter((call) => call === 'openChain')).toHaveLength(1)
    expect(gate.disposed).toEqual([])
    expect(asked).toHaveLength(spent)
    expect((await runs.run(answered.runId))?.draft).toEqual({ chain: 'chain-1', id: 'draft-1' })
  })

  // The notes of the authoring round live on the outcome and nowhere else, so a replay that read
  // the draft back out of the store alone would answer the same call with less than the first call
  // did. They are recorded with the draft (`DocumentedDraft`) and travel with it.
  it('replays the notes the authoring round wrote, which the draft store does not hold', async () => {
    const { service, gate } = harness({
      answers: {
        intent: QUESTION_INTENT,
        changeSet: JSON.stringify({
          pieces: [
            { kind: 'write', path: PAGE_PATH, content: '# Deploy\n\nSepaBox writes at 02:00.\n' },
          ],
          notes: ['I could not tell whether this wiki already holds a SepaBox page.'],
        }),
      },
      answerText: SEPABOX,
    })
    const answered = await service.request({ caller: CHANGE.caller, prompt: 'What is SepaBox?' })
    if (answered.kind !== 'answered') throw new Error(`the agent answered "${answered.kind}"`)
    const take = {
      caller: CHANGE.caller,
      prompt: TAKE_IT_UP,
      run: answered.runId,
      acknowledgedAnswer: answered.answerId,
    }
    const first = await service.request(take)
    if (first.kind !== 'drafted') throw new Error(`the agent answered "${first.kind}"`)
    expect(first.draft.notes).toEqual([
      'I could not tell whether this wiki already holds a SepaBox page.',
    ])

    gate.nextChain = 'chain-2'
    const again = await service.request(take)

    expect(again.kind).toBe('drafted')
    if (again.kind !== 'drafted') throw new Error('unreachable')
    expect(again.draft.notes).toEqual(first.draft.notes)
    // And they were REPLAYED and not written again: no second authoring round happened, so these
    // are the notes of the round the person was handed rather than a second model's remarks that
    // happen to read the same in a fixture.
    expect(gate.calls.filter((call) => call === 'openChain')).toHaveLength(1)
  })

  // The one case where the acceptance is authored a second time, and it is not a second draft at
  // all: the chain was disposed, so there is nothing to hand back and nothing to throw away.
  it('authors again when the recorded draft is gone, because nothing is replaced then', async () => {
    const { service, gate } = harness({
      answers: { intent: QUESTION_INTENT },
      answerText: SEPABOX,
    })
    const answered = await service.request({ caller: CHANGE.caller, prompt: 'What is SepaBox?' })
    if (answered.kind !== 'answered') throw new Error(`the agent answered "${answered.kind}"`)
    const take = {
      caller: CHANGE.caller,
      prompt: TAKE_IT_UP,
      run: answered.runId,
      acknowledgedAnswer: answered.answerId,
    }
    const first = await service.request(take)
    if (first.kind !== 'drafted') throw new Error(`the agent answered "${first.kind}"`)

    // The draft store no longer holds it, which is what a disposed chain looks like from here.
    gate.stored = undefined
    gate.nextChain = 'chain-2'
    const again = await service.request(take)

    expect(again.kind).toBe('drafted')
    expect(gate.calls.filter((call) => call === 'openChain')).toHaveLength(2)
  })

  // The cited page of THIS wiki, which is the one thing the material alone cannot say. Without it
  // the authoring prompt states that no page documents the topic yet, which is false about an
  // answer drawn from a page of the very wiki the draft is written into, and the reviewer refuses a
  // draft that repeats what another page already says.
  it('shows the author the cited pages of this wiki, and names the topic as they do', async () => {
    const { service, asked } = harness({
      answers: { intent: QUESTION_INTENT },
      answerText: SEPABOX,
      citations: [citation(DOCUMENT)],
      corpus: [corpusPage(PAGE_PATH, '# Deploy\n\nthe deploy step is manual\n')],
    })
    const answered = await service.request({ caller: CHANGE.caller, prompt: 'What is SepaBox?' })
    if (answered.kind !== 'answered') throw new Error(`the agent answered "${answered.kind}"`)

    const drafted = await service.request({
      caller: CHANGE.caller,
      prompt: TAKE_IT_UP,
      run: answered.runId,
      acknowledgedAnswer: answered.answerId,
    })

    expect(drafted.kind).toBe('drafted')
    if (drafted.kind !== 'drafted') throw new Error('unreachable')
    const changeSet = asked.find((ask) => ask.system === CHANGE_SET_SYSTEM)
    expect(changeSet?.userText).toContain('the deploy step is manual')
    expect(changeSet?.userText).not.toContain('No page documents this topic yet.')
    // `topicOf`'s own rule, reached because the cited page carries a target: a topic that is
    // already documented is already spelled somewhere.
    expect(changeSet?.userText).toContain('The topic: deploy step')
    // A page of this wiki is editable, so the draft stands beside nothing.
    expect(drafted.elsewhere).toBeUndefined()
  })

  // POINT 3 OF THE REVIEW. `citedPages` kept a citation only when its document id named a page of a
  // working wiki, and no source reader ingests a wiki yet (`pages.ts:15-18`), so the list was EMPTY
  // on every live request: the author was told "No page documents this topic yet" over material
  // taken from those very pages, the foreign-page block was never rendered, and `elsewhere` could
  // not be set on this lane at all. The copy that ruling 2 closes on the change lane was wide open
  // here.
  it('resolves a cited page of another source and drafts beside it, never over it', async () => {
    const sepabox = 'gitlab:workbench-demo/handbook/docs/sepabox.md'
    const { service, asked, read } = harness({
      answers: { intent: QUESTION_INTENT },
      answerText: SEPABOX,
      citations: [citation(sepabox)],
      documents: [
        {
          ...document(),
          id: sepabox,
          title: { de: 'SepaBox', en: 'SepaBox', zh: 'SepaBox' },
          body: { en: '# SepaBox\n\nSepaBox writes the payment file at 02:00.\n' },
          url: 'https://gitlab/workbench-demo/handbook/docs/sepabox.md',
        },
      ],
    })
    const answered = await service.request({ caller: CHANGE.caller, prompt: 'What is SepaBox?' })
    if (answered.kind !== 'answered') throw new Error(`the agent answered "${answered.kind}"`)

    const drafted = await service.request({
      caller: CHANGE.caller,
      prompt: TAKE_IT_UP,
      run: answered.runId,
      acknowledgedAnswer: answered.answerId,
    })

    expect(drafted.kind).toBe('drafted')
    if (drafted.kind !== 'drafted') throw new Error('unreachable')
    // Read through the READ PATH and for the person the answer was given to, which is what makes a
    // citation of any source resolvable at all.
    expect(read.getDocument).toHaveBeenCalledWith(sepabox, PERSON)
    const changeSet = asked.find((ask) => ask.system === CHANGE_SET_SYSTEM)
    // The page arrives as what it is: a link to write beside, under the rule that says link rather
    // than repeat, and never as a path a piece may name.
    expect(changeSet?.userText).toContain('WRITE A DELTA AND LINK')
    expect(changeSet?.userText).toContain(
      '## SepaBox (gitlab, https://gitlab/workbench-demo/handbook/docs/sepabox.md)',
    )
    expect(changeSet?.userText).toContain('SepaBox writes the payment file at 02:00.')
    expect(changeSet?.userText).not.toContain('No page documents this topic yet')
    // And the person is told what their draft stands beside, which is the half of the ruling this
    // lane could not state at all.
    expect(drafted.elsewhere?.detail).toContain('an addition BESIDE that documentation')
    expect(drafted.elsewhere?.pages.map((page) => page.documentId)).toEqual([sepabox])
  })

  it('refuses a follow-up that names a run holding nothing the second text answers', async () => {
    const { service, asked } = harness()
    const drafted = await service.request(CHANGE)
    if (drafted.kind !== 'drafted') throw new Error(`the agent answered "${drafted.kind}"`)
    const spent = asked.length

    await expect(
      service.request({
        caller: CHANGE.caller,
        prompt: 'Yes, please document this answer.',
        run: drafted.runId,
      }),
    ).rejects.toBeInstanceOf(UnrelatedRunError)

    // This run holds a draft: no report to acknowledge and no answer to document, so there is still
    // no way to tell which of the two texts is the request. Refused before a model call is spent on
    // it and before a second chain is opened.
    expect(asked).toHaveLength(spent)
  })

  it('reads the acknowledging second call of a removal as the request the run was opened for', async () => {
    const { service, asked, read } = removalHarness()
    const reported = await service.request({
      caller: CHANGE.caller,
      prompt: 'drop the deploy step note',
    })
    if (reported.kind !== 'ramifications') throw new Error('unreachable')

    const drafted = await service.request({
      caller: CHANGE.caller,
      prompt: 'yes, go ahead',
      run: reported.runId,
      acknowledgedReport: reported.report.id,
    })

    // The one shape where two texts are legitimate, and the run's is the request: the person is
    // acknowledging a report about the request they made, so their "go ahead" is an answer and not
    // a new subject. The author is shown the request and never the acknowledgement.
    expect(drafted.kind).toBe('drafted')
    const changeSet = asked.find((ask) => ask.system === CHANGE_SET_SYSTEM)
    expect(changeSet?.userText).toContain('drop the deploy step note')
    expect(changeSet?.userText).not.toContain('yes, go ahead')
    // The SEARCH too, which is where the two texts used to part company: the second call searched
    // the acknowledgement and then reported on the pages that came back for it.
    expect(read.searchKb).toHaveBeenLastCalledWith('drop the deploy step note', PERSON)
  })

  it('answers feedback the code cannot serve without revising the draft', async () => {
    const { service, gate, code } = harness()
    const drafted = await service.request(CHANGE)
    if (drafted.kind !== 'drafted') throw new Error('unreachable')
    code.analyze = jest.fn(async () => ({
      kind: 'not-in-code' as const,
      detail: 'I read the code and did not find this topic in it. What I read: ai-workbench.',
    }))

    const outcome = await service.feedback({
      caller: CHANGE.caller,
      chain: drafted.draft.chain,
      id: drafted.draft.draftId,
      prompt: 'name the retry limit the code actually uses',
      needsCodeAnalysis: true,
    })

    // `UC-DOCAG-6`'s second scenario asks for the code to be read again, and the reading happened:
    // it found nothing. A revision written anyway is a page written out of an absence, which is the
    // request lane's defect arriving one lane later. No round is spent, so the draft in hand can
    // take another piece of feedback.
    expect(outcome).toMatchObject({ kind: 'not-found', followUp: FURTHER_CHANGES })
    expect(gate.calls).toEqual(['openChain', 'draft'])
  })

  // The three refusals of this lane, and the feedback round costs nothing on any of them: the draft
  // in hand is untouched and the person can send feedback on it again. The case above is the one
  // that answers `not-found`; these two are the pair the split of 2026-09-18 separated, arriving
  // one lane later than the request-lane pair above.
  it.each([
    {
      what: 'a deployment that cannot read code',
      notes: { kind: 'unavailable' as const, detail: NO_CODE_ANALYSIS_DETAIL },
      expected: 'unavailable',
    },
    {
      what: 'an analysis the model did not finish',
      notes: {
        kind: 'model-gave-up' as const,
        detail: 'the claude CLI produced no result within 600000ms',
      },
      expected: 'model-gave-up',
    },
  ])('answers feedback over $what without revising the draft', async ({ notes, expected }) => {
    const { service, gate, code } = harness()
    const drafted = await service.request(CHANGE)
    if (drafted.kind !== 'drafted') throw new Error('unreachable')
    code.analyze = jest.fn(async () => notes)

    const outcome = await service.feedback({
      caller: CHANGE.caller,
      chain: drafted.draft.chain,
      id: drafted.draft.draftId,
      prompt: 'name the retry limit the code actually uses',
      needsCodeAnalysis: true,
    })

    expect(outcome).toMatchObject({ kind: expected, detail: notes.detail })
    // No second authoring round: the revision is not written from an absence, and the draft stands.
    expect(gate.calls).toEqual(['openChain', 'draft'])
  })
})

// -------------------------------------------------------------------------------------------------
// The offer taken up without the two ids it needs
// -------------------------------------------------------------------------------------------------
//
// The door beside the one the acceptance closed. `requireOneRequest` returns at once when no run is
// named, so a person who followed the offer literally, without the run id, sent their confirmation
// as an ordinary addition request. MEASURED twice against the running deployment: 628 seconds and a
// reviewer-approved 9670 character page about the confirmation sentence in the campaign, 170 seconds
// and an `unavailable` whose detail is the authoring model saying the topic "is a conversational
// fragment ... not a subject" on 2026-09-18.

describe('a request that is nothing but a yes', () => {
  it('is refused before a run, a search or a single model call', async () => {
    const { service, gate, read, runs, asked } = harness()

    const outcome = await service.request({ caller: CHANGE.caller, prompt: TAKE_IT_UP })

    expect(outcome.kind).toBe('names-nothing')
    if (outcome.kind !== 'names-nothing') throw new Error('unreachable')
    // The refusal names what the reply is missing, and both values were handed to the person in the
    // answer they are replying to.
    expect(outcome.detail).toContain('`run`')
    expect(outcome.detail).toContain('`acknowledgedAnswer`')
    expect(outcome.detail).toContain('`answerId`')
    // And nothing at all was spent on it: no run, no chain, no search, not one model call. That is
    // the whole point of judging it here rather than one reading later.
    expect(await runs.live()).toEqual([])
    expect(gate.calls).toEqual([])
    expect(read.searchKb).not.toHaveBeenCalled()
    expect(asked).toEqual([])
    expect(outcome).not.toHaveProperty('runId')
  })

  it('refuses in English whichever language the person wrote in', async () => {
    const { service } = harness()

    const german = await service.request({
      caller: CHANGE.caller,
      prompt: 'Ja, bitte dokumentiere das',
    })
    const english = await service.request({
      caller: CHANGE.caller,
      prompt: 'Yes, please document that',
    })

    // The refusal is a string in a source file, so it is English whatever the request was written
    // in; only the report a model writes follows the request (`doc-agent.errors.ts`).
    expect((german as { detail: string }).detail).toContain(
      'says yes and names nothing to document',
    )
    expect((english as { detail: string }).detail).toContain(
      'says yes and names nothing to document',
    )
  })

  it('lets a short request that names a subject through', async () => {
    const { service } = harness()

    // One word outside the vocabulary of saying yes is a subject, and the whole rule is that every
    // word has to be inside it. A guard that refused this would be worse than the defect.
    const outcome = await service.request({
      caller: CHANGE.caller,
      prompt: 'Ja, bitte dokumentiere ZUGFeRD',
    })

    expect(outcome.kind).not.toBe('names-nothing')
  })

  it('reads the acknowledged confirmation of a removal as the request the run holds', async () => {
    const { service } = removalHarness()
    const reported = await service.request({
      caller: CHANGE.caller,
      prompt: 'drop the deploy step note',
    })
    if (reported.kind !== 'ramifications') throw new Error('unreachable')

    // "Ja, bitte" IS nothing but a yes, and here it is the legitimate one: the run holds the request
    // and the person is acknowledging a report about it, so the text that is judged is the run's.
    const drafted = await service.request({
      caller: CHANGE.caller,
      prompt: 'Ja, bitte',
      run: reported.runId,
      acknowledgedReport: reported.report.id,
    })

    expect(drafted.kind).toBe('drafted')
  })
})

// The offer that closes an answered outcome. It is a string in a source file, so it is English on
// every request; the German answer below is the case that used to render a German offer.
const WEBDB_DE = [
  'Die webDB ist die Testdatenbank des SampleApp, in der die Testdaten für die automatisierten',
  'Abnahmetests liegen. Sie wird vor jedem Lauf zurückgesetzt und danach mit den Datensätzen des',
  'Testkatalogs befüllt, damit jeder Lauf auf demselben Stand beginnt und kein Test von einem',
  'anderen abhängt. Die Injektion der Daten geschieht über die Skripte des Testkatalogs.',
].join(' ')

describe('the offer that closes an answered outcome', () => {
  it('is the one English sentence, under a German answer as well', async () => {
    const { service } = harness({
      answers: { intent: QUESTION_INTENT },
      answerText: WEBDB_DE,
    })

    const answered = await service.request({ caller: CHANGE.caller, prompt: 'Was ist die webDB?' })

    expect(answered.kind).toBe('answered')
    if (answered.kind !== 'answered') throw new Error('unreachable')
    expect(answered.offer).toBe(DOCUMENT_THE_ANSWER_OFFER)
    // And it names the two values the follow-up has to carry, which the sentence it replaces did
    // not: it said "say so", and saying so is the call that gets refused.
    expect(answered.offer).toContain('`run`')
    expect(answered.offer).toContain('`acknowledgedAnswer`')
  })
})

// -------------------------------------------------------------------------------------------------
// Where the root of a chain comes from
// -------------------------------------------------------------------------------------------------
//
// Against the REAL `WriteGateService`, because that is the whole of the question: does the service
// that HOLDS the clone answer for every chain this agent authors into. `GateSpy` above cannot say.
// It hands out a root of its own, holds no workspace and declares no `rootOf` at all, so a case
// built on it passes whichever way round the agent reads the root.

const HELD_WIKI = 'ai-workbench'
const HELD_PAGE = 'notes/retry.md'
// The code-path record is part of the fixture rather than an afterthought: an L5 page owes one
// (`checks/code-path-record.ts`), and a body without it is a draft the mechanical checks flag. These
// cases are about where the workspace root comes from, and a flagged draft sends them through the
// repair loop instead, where the canned model answers the NEXT content and the revision they assert
// has already happened by the time feedback is sent.
const HELD_BODY = [
  '---',
  "code-paths: ['ai-workbench:backend/src/core/kb/**']",
  '---',
  '',
  '# Retry',
  '',
  'The retry notes live here.',
  '',
].join('\n')
// The layer comes off the real table rather than a literal beside the content, which is what keeps
// the placement decision below a decision of `layer.ts`.
const HELD_CORPUS: CorpusPage[] = [heldCorpusPage(HELD_WIKI, HELD_PAGE, HELD_BODY)]

// Both are APPENDS to the page the corpus already holds, which is what the workspace behind the gate
// models: a change above the end would fail inside the fixture rather than inside an assertion.
const STAGED = `${HELD_BODY}\nThe service retries a failed call.\n`
const REVISED = `${STAGED}The service gives up after two attempts.\n`
// A round that REPLACES the staged sentence instead of appending to it, which is the shape the base
// diff cannot report: the chain added that sentence itself, so taking it out again removes nothing
// from the wiki.
const TRIMMED = `${HELD_BODY}\nThe service retries twice.\n`
const MORE = 'name the retry limit the code actually uses'

// The two collaborators no case here reaches: nothing below asks a question, and nothing below
// declares that its feedback needs the code read again. A proxy rather than a hand-written object,
// because naming a method on either would be a second and possibly wrong statement about its shape.
const outOfReach = (what: string) =>
  new Proxy(
    {},
    {
      get: () => (): never => {
        throw new Error(`${what} is not reached here`)
      },
    },
  ) as never

// One model, answering by SYSTEM PROMPT. The change sets are a queue, so the revision really is a
// different draft: a draft id is the content hash over `(wiki, base, patch)`, and a fake that
// repeated itself would answer the id it was given and look like a revision that changed nothing.
function modelWriting(contents: string[]): TextGenerationService {
  let written = 0
  const generate = async (system: string): Promise<string> => {
    if (system === INTENT_SYSTEM) {
      return '{"kind":"change","adds":true,"removes":false,"verdict":"none"}'
    }
    if (system === SYSTEMS_SYSTEM) return '{"systems":[]}'
    if (system === GUIDELINE_SYSTEM) return '{"verdict":"allowed"}'
    if (system === CHANGE_SET_SYSTEM) {
      const content = contents[Math.min(written++, contents.length - 1)]
      return JSON.stringify({ pieces: [{ kind: 'write', path: HELD_PAGE, content }] })
    }
    throw new Error('the service asked a system prompt this case arranged no answer for')
  }
  return { generate } as unknown as TextGenerationService
}

// The agent on the real gate. The knowledge base answers NOTHING, so a request carrying supplied
// text drafts from that text and the code is never analyzed (`route.ts`, row six).
function agentOn(
  spy: DocAgentGateSpy,
  runs: InMemoryRunStore,
  contents: string[],
): DocAgentService {
  const corpus = {
    pages: async () => HELD_CORPUS,
    page: async (wiki: string, path: string) =>
      HELD_CORPUS.find((page) => page.wiki === wiki && page.path === path),
  } as unknown as WriteCorpusPort
  const read = { searchKb: async () => searched([]) } as unknown as KbReadService
  return new DocAgentService(
    spy.gate,
    corpus,
    read,
    outOfReach('the answer lane'),
    modelWriting(contents),
    outOfReach('the code analysis'),
    runs,
    new InMemoryAbandonNotices({ now: () => NOW }),
    new NodeWorkspaceFiles(),
    {
      wiki: HELD_WIKI,
      runTtlMs: TTL_MS,
      modelTimeoutMs: DEFAULT_MODEL_TIMEOUT_MS,
      modelIdleMs: DEFAULT_MODEL_IDLE_MS,
      now: () => NOW,
      newRunId: () => 'run-1',
    },
  )
}

const FROM_THE_PAGE = { kind: 'page' as const, username: PERSON }

// A chain and a draft the agent never opened: the gate holds the clone, the run store holds the
// pair, and the agent is handed both. That is what a front end sending feedback really arrives at
// (`uc-docag-6.spec.ts` builds the same Given), and it is the case no map inside the agent could
// ever answer for, because only the method that opens a chain fills one.
async function openedOnTheGate(spy: DocAgentGateSpy, runs: InMemoryRunStore) {
  const opened = await spy.gate.openChain({ wiki: HELD_WIKI, actor: DOC_AGENT_ACTOR })
  await new NodeWorkspaceFiles().write(opened.root, HELD_PAGE, STAGED)
  const first = await spy.gate.draft({ chain: opened.chain, actor: DOC_AGENT_ACTOR })
  if (first.kind !== 'drafted') throw new Error(`the chain answered "${first.kind}"`)

  const run = await runs.openRun({
    caller: 'page',
    requestedBy: PERSON,
    openedBy: DOC_AGENT_ACTOR,
    wiki: HELD_WIKI,
    userPrompt: 'document what the retry does',
  })
  await runs.holdDraft(run.run, { chain: opened.chain, id: first.draft.id })
  return { chain: opened.chain, id: first.draft.id }
}

// The revision as it comes back out of the gate. Asserted rather than the outcome kind alone: the
// patch is taken from the clone the gate holds, so a piece carrying `REVISED` proves the agent
// authored into THAT tree and not into some path it remembered.
const wroteTheRevision = [
  { path: HELD_PAGE, kind: 'modified', content: REVISED, removedLineCount: 0 },
]

describe('the root of a chain comes from the gate that holds the clone', () => {
  it('authors into a chain the agent did not open', async () => {
    const spy = docAgentGateSpy(HELD_CORPUS)
    const runs = new InMemoryRunStore({ now: () => NOW, newRunId: () => 'run-1' })
    try {
      const shown = await openedOnTheGate(spy, runs)
      const outcome = await agentOn(spy, runs, [REVISED]).feedback({
        caller: FROM_THE_PAGE,
        chain: shown.chain,
        id: shown.id,
        prompt: MORE,
      })
      if (outcome.kind !== 'drafted') throw new Error(`the agent answered "${outcome.kind}"`)
      expect(outcome.draft.pieces).toEqual(wroteTheRevision)
    } finally {
      spy.dispose()
    }
  })

  // The other half, and the one that would catch the agent's own map being deleted wrongly: a chain
  // the agent DID open, authored into on a LATER call. The map was the only thing that answered
  // here while it existed, so an agent reading the gate alone has to get the same root back or this
  // revision raises `WorkspaceGoneError` instead of reaching a draft.
  it('authors into a chain it opened itself on a later call', async () => {
    const spy = docAgentGateSpy(HELD_CORPUS)
    const runs = new InMemoryRunStore({ now: () => NOW, newRunId: () => 'run-1' })
    try {
      const service = agentOn(spy, runs, [STAGED, REVISED])
      const drafted = await service.request({
        caller: FROM_THE_PAGE,
        prompt: 'document what the retry does',
        supplied: STAGED,
      })
      if (drafted.kind !== 'drafted') throw new Error(`the agent answered "${drafted.kind}"`)

      const revised = await service.feedback({
        caller: FROM_THE_PAGE,
        chain: drafted.draft.chain,
        id: drafted.draft.draftId,
        prompt: MORE,
      })
      if (revised.kind !== 'drafted') throw new Error(`the agent answered "${revised.kind}"`)
      expect(revised.draft.pieces).toEqual(wroteTheRevision)
      // A new draft and not the one it was given: an agent that staged nothing would come back with
      // the id it was handed, because the id is the hash of the material.
      expect(revised.draft.draftId).not.toBe(drafted.draft.draftId)
    } finally {
      spy.dispose()
    }
  })

  it('finds no root once the chain is disposed, and authors nothing into it', async () => {
    const spy = docAgentGateSpy(HELD_CORPUS)
    const runs = new InMemoryRunStore({ now: () => NOW, newRunId: () => 'run-1' })
    try {
      const shown = await openedOnTheGate(spy, runs)
      // Straight on the gate, under the party that opened the chain, which is the state the sweep
      // and every refused request leave behind. The run store still holds the pair, so the refusal
      // below is about the WORKSPACE and cannot be the draft going missing instead.
      await spy.gate.dispose({ chain: shown.chain, actor: DOC_AGENT_ACTOR })

      await expect(
        agentOn(spy, runs, [REVISED]).feedback({
          caller: FROM_THE_PAGE,
          chain: shown.chain,
          id: shown.id,
          prompt: MORE,
        }),
        // `WorkspaceGoneError` and no longer `NoDraftYetError`, and the old expectation was wrong
        // rather than merely renamed: what this case establishes is a chain that IS known and whose
        // clone this process no longer holds, which is `WorkspaceGoneError`'s own sentence and the
        // 410 `doc-agent.controller.ts` documents, while `NoDraftYetError` is the 404 for something
        // this process cannot address at all.
      ).rejects.toThrow(WorkspaceGoneError)
      // And nothing was authored on the way to that refusal: the root is read before the model is
      // asked for a change set, so the gate saw no second draft call at all.
      expect(spy.gate.draft).toHaveBeenCalledTimes(1)
    } finally {
      spy.dispose()
    }
  })
})

// What ONE ROUND changed, which the base diff cannot answer. It is taken against the wiki as it
// stood before the chain was opened, so a round that cuts a line out of a page the chain itself
// added reports no removal at all: honest about the wiki, and useless to the person checking that
// their feedback was carried out and nothing else was. MEASURED against the running deployment.
describe('a round of feedback says what it changed since the draft the user saw', () => {
  it('names the line it replaced, where the base diff reports no removal at all', async () => {
    const spy = docAgentGateSpy(HELD_CORPUS)
    const runs = new InMemoryRunStore({ now: () => NOW, newRunId: () => 'run-1' })
    try {
      const shown = await openedOnTheGate(spy, runs)
      const outcome = await agentOn(spy, runs, [TRIMMED]).feedback({
        caller: FROM_THE_PAGE,
        chain: shown.chain,
        id: shown.id,
        prompt: MORE,
      })
      if (outcome.kind !== 'drafted') throw new Error(`the agent answered "${outcome.kind}"`)

      // Both base-diff numbers stay what they were, and both are right: the round takes nothing out
      // of the wiki, because the sentence it removed was never in the wiki.
      expect(outcome.draft.removedLines).toEqual([])
      expect(outcome.draft.pieces[0].removedLineCount).toBe(0)

      expect(outcome.draft.sinceLastRound).toEqual([
        {
          path: HELD_PAGE,
          addedLines: ['The service retries twice.'],
          removedLines: ['The service retries a failed call.'],
        },
      ])
    } finally {
      spy.dispose()
    }
  })
})

// Ruling 3 of 2026-09-17, on the call that is the last chance to carry it out: "refresh the clone
// and re-apply. Then the draft goes through review AGAIN, and a refreshed draft is a NEW draft: it
// has to be authorized again, never carried over on the earlier authorization. If the refresh
// produces merge conflicts, the agent resolves them itself and the result is a new draft."
//
// WHAT WAS MEASURED, and it is what these cases are the barrier for: a live run drafted two pages,
// an unrelated commit landed in the wiki between the drafting and the confirm, the confirm refused
// with `stale-base`, and the whole drafting session was thrown away over a commit that touched
// neither drafted page. `WriteGateService.refresh` was built for exactly that and had no caller at
// all, so the refusal's own message ("refresh this chain ... and authorize the draft that comes
// out") named a road nobody could walk.
describe('the wiki that moved while a draft was waiting', () => {
  it('leaves an unmoved wiki alone: the draft in hand is still the draft, and the grant is minted', async () => {
    const { service, gate } = harness()
    const drafted = await service.request(CHANGE)
    if (drafted.kind !== 'drafted') throw new Error('unreachable')

    const outcome = await service.authorize({ run: drafted.runId, actor: PERSON })

    expect(outcome).toMatchObject({ kind: 'authorized', grant: 'grant-1' })
    // The chain is asked, always, because nothing else can tell: the answer is `current` here and
    // the call carries on exactly as it did before the recovery existed.
    expect(gate.refreshed).toEqual([{ chain: 'chain-1', actor: DOC_AGENT_ACTOR }])
  })

  // THE CASE. Without the refresh the grant below is minted against a base the wiki has moved past,
  // the confirm next door refuses it with `stale-base`, and the session is gone.
  it('re-applies the work and answers that draft instead of a grant, with a new id', async () => {
    const { service, gate, runs } = harness()
    const drafted = await service.request(CHANGE)
    if (drafted.kind !== 'drafted') throw new Error('unreachable')
    const first = drafted.draft.draftId
    gate.refreshes = [{ kind: 'refreshed', head: 'a'.repeat(40), draft: draftOf('draft-9') }]

    const outcome = await service.authorize({ run: drafted.runId, actor: PERSON })

    expect(outcome.kind).toBe('refreshed')
    if (outcome.kind !== 'refreshed') throw new Error('unreachable')
    expect(outcome.head).toBe('a'.repeat(40))
    // A NEW DRAFT, which is the whole of the ruling's second half: a new base is a new id
    // (`write-shapes.ts`'s `Draft`), so the person has to read this one and authorize it.
    expect(outcome.draft.draftId).toBe('draft-9')
    expect(outcome.draft.draftId).not.toBe(first)
    // AND NO GRANT. The earlier authorization does not carry over, and this call does not quietly
    // mint a new one for a draft nobody has read.
    expect(gate.calls).not.toContain('authorize')
    // The run points at the draft the person was just handed, so the next authorize is about it.
    // Without this the run would keep naming the draft the wiki has moved past, and every further
    // call would walk back into the same refusal.
    expect((await runs.run(drafted.runId))?.draft).toEqual({ chain: 'chain-1', id: 'draft-9' })
  })

  it('settles the pages the re-apply could not, and answers the draft that came out of it', async () => {
    const { service, gate, written, asked } = harness()
    const drafted = await service.request(CHANGE)
    if (drafted.kind !== 'drafted') throw new Error('unreachable')
    gate.refreshes = [
      {
        kind: 'conflicted',
        head: 'a'.repeat(40),
        paths: [PAGE_PATH],
        collisions: [{ path: PAGE_PATH, kind: 'merged' }],
      },
      { kind: 'refreshed', head: 'a'.repeat(40), draft: draftOf('draft-9') },
    ]

    const outcome = await service.authorize({ run: drafted.runId, actor: PERSON })

    // "The agent resolves them itself and the result is a new draft": one authoring round over the
    // conflicted page, written back into the chain's own workspace, and then the SECOND refresh,
    // which re-applies nothing and produces the draft.
    expect(written.map((page) => page.path)).toContain(PAGE_PATH)
    expect(gate.refreshed).toHaveLength(2)
    expect(outcome).toMatchObject({ kind: 'refreshed', draft: { draftId: 'draft-9' } })

    // The model is told WHICH page and WHAT KIND of disagreement it carries. The kinds are the half
    // the outcome used to drop: `restored` and `held-back` leave no marker in the page, so an agent
    // told only to resolve the conflict would open a clean-looking file and report it settled.
    const settling = asked.filter((one) => one.system === CHANGE_SET_SYSTEM).at(-1)
    expect(settling?.userText).toContain(PAGE_PATH)
    expect(settling?.userText).toContain('conflict markers')
    // The request the change was written for travels with it, because settling a disagreement is a
    // judgement about what the change was for.
    expect(settling?.userText).toContain('document the deploy step')
  })

  it('names the pages and their kinds when a settled conflict comes back conflicted, and writes nothing', async () => {
    const { service, gate } = harness()
    const drafted = await service.request(CHANGE)
    if (drafted.kind !== 'drafted') throw new Error('unreachable')
    const conflict: RefreshOutcome = {
      kind: 'conflicted',
      head: 'a'.repeat(40),
      paths: [PAGE_PATH],
      collisions: [{ path: PAGE_PATH, kind: 'held-back' }],
    }
    gate.refreshes = [conflict, conflict]

    const outcome = await service.authorize({ run: drafted.runId, actor: PERSON })

    // Reported rather than settled a second time: a disagreement that survived one pass is one a
    // person has to look at, and a second round would author against the same page with the same
    // instruction. Nothing is written and no grant is minted.
    //
    // `nothing-to-write` and not `unavailable`: the settling pass ran and answered, this deployment
    // is healthy, and a wiki moving under a draft is a thing that happens rather than a fault. What
    // is left is the agent having nothing it can write, with the pages named for the person who
    // decides next. So it leaves on a 200, like `deadlocked`, and calls nobody out of bed.
    expect(outcome.kind).toBe('nothing-to-write')
    if (outcome.kind !== 'nothing-to-write') throw new Error('unreachable')
    expect(outcome.detail).toContain(PAGE_PATH)
    expect(outcome.detail).toContain('held-back')
    expect(gate.calls).not.toContain('authorize')
  })

  it('refreshes as the party that OPENED the chain, which on this lane is not the person', async () => {
    const { service, gate } = harness()
    const drafted = await service.request(CHANGE)
    if (drafted.kind !== 'drafted') throw new Error('unreachable')

    await service.authorize({ run: drafted.runId, actor: PERSON })

    // A page-lane chain is opened under the service actor, and the gate admits the opener and the
    // party the chain was opened for (`write-gate.service.ts`'s `requireChainParty`). The agent is
    // the first of those two; the person is the second, over
    // `POST /api/kb/write/chains/:chain/refresh`.
    expect(gate.refreshed).toEqual([{ chain: 'chain-1', actor: DOC_AGENT_ACTOR }])
    expect(DOC_AGENT_ACTOR).not.toBe(PERSON)
  })

  // The OWN run that holds no draft, which is the other side of the line the two errors draw. It
  // used to raise `NoDraftYetError`, the 404 class for something this process cannot address, so a
  // front end mapping 404 to "your run is gone" dropped a run the person could still authorize once
  // the draft arrived. MEASURED against the running backend: `authorize` on an answered run of the
  // caller answered 404, and four milliseconds later a 409 on the same run proved it was live and
  // theirs throughout.
  it('refuses the requester of a run that holds no draft with the 409 error, not the 404 one', async () => {
    const { service, runs, gate } = harness()
    const opened = await runs.openRun({
      caller: 'page',
      requestedBy: PERSON,
      openedBy: DOC_AGENT_ACTOR,
      wiki: GENERAL_WIKI,
      userPrompt: 'what is the difference between PSA and PCA',
    })

    const refused: unknown = await service
      .authorize({ run: opened.run, actor: PERSON })
      .catch((err: unknown) => err)

    expect(refused).toBeInstanceOf(NoDraftOnRunError)
    // The run is not ended by the refusal, and the sentence says so rather than sending the person
    // to open a new request.
    expect((refused as Error).message).toContain('still yours and still open')
    expect(await runs.run(opened.run)).toBeDefined()
    // And nothing was reached behind the draft check: no chain was refreshed and none was
    // authorized for a run that has neither.
    expect(gate.calls).not.toContain('refresh')
  })

  it('refuses a stranger before it touches the chain at all', async () => {
    const { service, gate } = harness()
    const drafted = await service.request(CHANGE)
    if (drafted.kind !== 'drafted') throw new Error('unreachable')

    await expect(
      service.authorize({ run: drafted.runId, actor: 'someone-else' }),
    ).rejects.toBeInstanceOf(ForeignRunError)
    // The requester check stays in front of everything, including the fetch: a stranger holding a
    // run id must not be able to move somebody else's workspace by asking to authorize.
    expect(gate.calls).not.toContain('refresh')
  })
})
