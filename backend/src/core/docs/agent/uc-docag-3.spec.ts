import { ucScenario } from '../../testing/uc-scenario'
import { DOC_AGENT_ACTOR } from './admission'
import { ambiguityOf } from './ambiguity'
import { DEFAULT_MODEL_IDLE_MS, DEFAULT_MODEL_TIMEOUT_MS } from './doc-agent.options'
import { DocAgentService } from './doc-agent.service'
import { INTENT_SYSTEM } from './intent-prompt'
import { pendingQuestionOf } from './pending-question'
import { RAMIFICATIONS_SYSTEM } from './ramifications-prompt'
import { RELEVANCE_SYSTEM } from './relevance-prompt'
import { InMemoryRunStore } from './run-store'
import { SYSTEMS_SYSTEM } from './topic-prompt'
import type { SystemCandidate } from './ambiguity'
import type { RunRecord } from './run-store'
import type { AnswerLane } from './answer'
import type { CodeAnalysisPort } from './code-analysis.port'
import type { AbandonNoticePort } from './abandon-notice'
import type { WorkspaceFilesPort } from './workspace-files'
import type { ContractKbDocument } from '../../kb/kb-read'
import type { KbReadService } from '../../kb/kb-read.service'
import type { CorpusPage } from '../../kb/write/write-shapes'
import type { WriteCorpusPort } from '../../kb/write/write-corpus'
import type { WriteGateService } from '../../kb/write/write-gate.service'
import type { TextGenerationService } from '../../textgen/textgen.service'

// `UC-DOCAG-3`, both scenarios. The run is the plan's one run record and the pause is the run
// store's own pair of transitions, because the use-case is about a request that survives between
// two calls: a fixture that paused a record of its own would claim an identity nothing in
// production holds.
//
// The SECOND scenario drives the real `DocAgentService`, and it has to. "Then the agent continues
// the work on the named system" is a sentence about what the agent does after the answer, and a
// claim written over the store alone asserts only that a record can be resumed: it cannot see
// whether the resumed request reaches the work, nor whether it still carries what the first request
// carried into it.

const T0 = 1_770_000_000_000
const WIKI = 'general-wiki'
const PERSON = 'mmg'
const PROMPT = 'document the login'
const PAGE_PATH = 'auth/login.md'
const DOCUMENT_ID = `wiki:${WIKI}/${PAGE_PATH}`

const CANDIDATES: SystemCandidate[] = [
  { system: 'sampleapp-core', why: 'the service holds the rule' },
  { system: 'sampleapp-frontend', why: 'the page shows it' },
]

// The page lane: the requesting person is `mmg` and the service actor opens, which is what
// `chainOpenerFor` returns for that lane.
const openRunOn = (runs: InMemoryRunStore): Promise<RunRecord> =>
  runs.openRun({
    caller: 'page',
    requestedBy: PERSON,
    openedBy: DOC_AGENT_ACTOR,
    wiki: WIKI,
    userPrompt: PROMPT,
  })

// The page the knowledge base already holds about the login, with the code-path record that names
// the two systems. The candidates the agent may offer come off THIS record (`systemsKnownTo`), so a
// model naming a third system could not produce one.
//
// THE FILE AND THE STORED PAGE ARE TWO SHAPES OF IT, and the split is the whole reason this
// use-case was unreachable in the running deployment. The wiki holds the file, block and all, and
// that is what the write corpus hands over. The knowledge base holds the page with the block
// REMOVED, because `buildDocument` strips it before it chunks, and what it declares comes back on
// `ContractKbDocument.facts` instead. This fixture used to hand the body back with the block still
// in it: a shape no read path produces, which let the claim pass over code that could never find a
// single candidate.
const LOGIN_FILE = [
  '---',
  "code-paths: ['sampleapp-core:src/**', 'sampleapp-frontend:src/**']",
  '---',
  '',
  '# Login',
  '',
  'The login is documented here, at length.',
  '',
].join('\n')

const LOGIN_BODY = '# Login\n\nThe login is documented here, at length.\n'

const LOGIN_FACTS = {
  codePaths: [
    { repo: 'sampleapp-core', glob: 'src/**' },
    { repo: 'sampleapp-frontend', glob: 'src/**' },
  ],
}

const corpus: CorpusPage[] = [{ wiki: WIKI, path: PAGE_PATH, layer: 'L5', content: LOGIN_FILE }]

const kb = {
  searchKb: async () => ({
    query: PROMPT,
    asOf: '2026-09-11T00:00:00.000Z',
    indexVersion: 1,
    reranked: false,
    hits: [
      {
        title: 'Login',
        source: 'wiki',
        score: 0.9,
        citation: `${DOCUMENT_ID}#login`,
        snippet: 'The login is documented here',
        via: {
          source: 'wiki',
          documentId: DOCUMENT_ID,
          anchor: 'Login',
          url: 'https://wiki/login',
        },
      },
    ],
  }),
  getDocument: async (): Promise<ContractKbDocument> => ({
    id: DOCUMENT_ID,
    source: 'wiki',
    contentType: 'markdown',
    sourceLang: 'en',
    title: { de: 'Login', en: 'Login', zh: 'Login' },
    body: { en: LOGIN_BODY },
    facts: LOGIN_FACTS,
    translations: { en: 'authoritative' },
    url: 'https://wiki/login',
    lastModified: '2026-09-10T00:00:00.000Z',
    asOf: '2026-09-11T00:00:00.000Z',
  }),
} as unknown as KbReadService

// The one collaborator that must never be reached on this lane, and it THROWS rather than answering
// something harmless: a question opens no chain, and a resumed removal reports before it drafts, so
// a gate call anywhere in this scenario is the claim failing rather than a detail.
const noGate = new Proxy(
  {},
  {
    get: (_target, name) => () => {
      throw new Error(
        `nothing in UC-DOCAG-3 opens a chain, and this call asked for ${String(name)}`,
      )
    },
  },
) as WriteGateService

// The model reads the request as a REMOVAL that judges nothing, which is the reading `readIntent`
// really answers when the words carry no verdict. What separates this request from one that
// restates the page is the verdict the USER gave, and `intentOf` is where the two meet.
function agentWith(runs: InMemoryRunStore) {
  const asked: string[] = []
  const generate = async (system: string): Promise<string> => {
    asked.push(system)
    if (system === INTENT_SYSTEM) {
      return '{"kind":"change","adds":false,"removes":true,"verdict":"none"}'
    }
    if (system === SYSTEMS_SYSTEM) {
      return JSON.stringify({
        candidates: CANDIDATES.map((c) => ({ system: c.system, why: c.why })),
      })
    }
    // The page the fixture search answers with IS the login flow this scenario removes from, so the
    // knowledge base check keeps it. Without an answer here the request would end as
    // `unavailable` before the question this claim is about is ever asked.
    if (system === RELEVANCE_SYSTEM) {
      return JSON.stringify({
        documents: [DOCUMENT_ID],
        summary: 'The login flow is written up on one page.',
      })
    }
    if (system === RAMIFICATIONS_SYSTEM) {
      return JSON.stringify({
        consequences: [{ path: PAGE_PATH, cost: 'nobody finds the login flow again' }],
      })
    }
    throw new Error('this scenario arranged no answer for that system prompt')
  }
  const service = new DocAgentService(
    noGate,
    { pages: async () => corpus, page: async () => undefined } as WriteCorpusPort,
    kb,
    {
      answer: () => {
        throw new Error('a change request never reaches the answer lane')
      },
    } as unknown as AnswerLane,
    { generate } as unknown as TextGenerationService,
    {
      analyze: async () => {
        throw new Error('a documented topic never reaches the code analysis')
      },
    } as CodeAnalysisPort,
    runs,
    { notify: async () => ({}) as never, inboxOf: async () => [] } as AbandonNoticePort,
    {
      read: async () => null,
      write: async () => undefined,
      remove: async () => undefined,
    } as WorkspaceFilesPort,
    {
      wiki: WIKI,
      runTtlMs: 60_000,
      modelTimeoutMs: DEFAULT_MODEL_TIMEOUT_MS,
      modelIdleMs: DEFAULT_MODEL_IDLE_MS,
      now: () => T0,
      newRunId: () => 'run-1',
    },
  )
  return { service, asked }
}

ucScenario(
  {
    uc: 'UC-DOCAG-3',
    anchor: 'e6a4133b',
    scenario: 'An ambiguous topic becomes a question to the user',
  },
  async () => {
    const runs = new InMemoryRunStore({ now: () => T0, newRunId: () => 'run-1' })
    const record = await openRunOn(runs)

    // "When the agent cannot determine which system the user means": two candidates and no answer,
    // which is the one input that can never settle itself.
    expect(ambiguityOf(CANDIDATES)).toEqual({ kind: 'ambiguous', candidates: CANDIDATES })

    const asked = await runs.awaitAnswer(record.run, pendingQuestionOf(CANDIDATES))

    // "Then the agent asks the user which system it must document." Both systems are named, because
    // a question naming one would be the pick this use-case exists against, dressed as a question.
    expect(asked.pending?.question).toContain('sampleapp-core')
    expect(asked.pending?.question).toContain('sampleapp-frontend')
    expect(asked.pending?.candidates).toEqual(CANDIDATES)

    // "And the agent forms no draft for that request." The run record is where a draft would stand:
    // `holdDraft` is the only transition that writes one, and the question lane never calls it. No
    // system is settled either, so nothing downstream can read a pick out of the paused run.
    expect(asked.draft).toBeUndefined()
    expect(asked.system).toBeUndefined()

    // Read once more over `live()`, the view the expiry sweep walks, because that is the reader the
    // absence has to hold for: one run is open and it holds no draft, so ending it frees a record
    // and disposes nothing.
    expect((await runs.live()).map((run) => run.draft)).toEqual([undefined])

    // The chain store itself is asserted empty where `DocAgentService` drives a real
    // `InMemoryDraftStore` end to end. Nothing in this lane takes a store to open a chain, so a
    // store built here and read at zero would be a statement about the fixture and not about the
    // agent, and it could not fail whatever the implementation did.
  },
)

ucScenario(
  {
    uc: 'UC-DOCAG-3',
    anchor: '15fd0f60',
    scenario: 'The answer of the user resumes the work',
  },
  async () => {
    const runs = new InMemoryRunStore({ now: () => T0, newRunId: () => 'run-1' })
    const record = await openRunOn(runs)
    await runs.awaitAnswer(record.run, pendingQuestionOf(CANDIDATES))

    // "Given the question of the agent about the system": read back by id on a second call, which
    // is the whole reason the run has an identity.
    const held = await runs.run(record.run)
    expect(held?.pending?.question).toContain('sampleapp-frontend')

    // "When the user names one system": the answer goes back through the SAME rule that produced
    // the question, which is why `ambiguityOf` takes the answer as a second argument instead of a
    // second function existing for the resume. The candidates come out of the stored record rather
    // than out of the constant above, so what the answer is checked against is what the question
    // actually offered.
    expect(ambiguityOf(held?.pending?.candidates ?? [], '  SampleApp-Frontend ')).toEqual({
      kind: 'settled',
      system: 'sampleapp-frontend',
    })

    const resumed = await runs.resume(record.run)

    // "Then the agent continues the work on the named system", and CONTINUES is the assertion. The
    // resumed request is the same request, by id and by prompt, and the question is gone. A new id
    // here would be a second run about the same topic, leaving the first one unanswered for the
    // expiry sweep to end under a user who had answered it.
    expect(resumed.run).toBe(record.run)
    expect(resumed.userPrompt).toBe(record.userPrompt)
    expect(resumed.requestedBy).toBe(record.requestedBy)
    expect(resumed.question).toBeUndefined()
    expect(resumed.pending).toBeUndefined()

    // Still no draft. The named system is what the service works from next, and drafting is the
    // step after this one.
    expect(resumed.draft).toBeUndefined()

    // And the same two calls through the real agent, because the store can only show that a record
    // was resumed. THE WORK is what the scenario's `Then` is about, so the rest of this case asks
    // the service what it does after the answer.
    const live = new InMemoryRunStore({ now: () => T0, newRunId: () => 'run-1' })
    const { service, asked } = agentWith(live)

    // The first call carries the user's own verdict on the existing page: they called it too long,
    // which is `UC-DOCAG-9`'s separator and the one thing that makes this a removal rather than a
    // request to have the page read back to them. The topic is ambiguous, so it becomes a question.
    const question = await service.request({
      caller: { kind: 'page', username: PERSON },
      prompt: PROMPT,
      verdict: 'too-long',
    })
    if (question.kind !== 'question') throw new Error('unreachable')
    expect(question.question).toContain('sampleapp-core')
    expect(question.question).toContain('sampleapp-frontend')

    // "When the user names one system": the answer, on the run the question named.
    const continued = await service.answerQuestion({
      run: question.runId,
      actor: PERSON,
      answer: 'sampleapp-frontend',
    })

    // "Then the agent continues the work on the named system." Three facts, and no two of them
    // stand in for each other:
    //
    //   * the named system reached the work. It is recorded on the run the work runs in, and the
    //     agent never asks which system it means a second time: one `SYSTEMS_SYSTEM` call across
    //     both HTTP calls, so nothing after the answer re-opens the question the answer settled.
    //   * the work is the SAME request. One run, one id, and the question is gone from it.
    //   * the work CONTINUES, past the point the question paused it: a removal of a documented page
    //     reaches the ramifications report of `UC-DOCAG-5`. That step is reachable only while the
    //     resumed request still carries the verdict the first call gave, because the model reads
    //     these words as judging nothing; a resumed request that dropped it routes to the row that
    //     reads the page back and asks about further changes, and the work stops where it paused.
    expect((await live.run(question.runId))?.system).toBe('sampleapp-frontend')
    expect(asked.filter((system) => system === SYSTEMS_SYSTEM)).toHaveLength(1)
    expect(continued).toMatchObject({ kind: 'ramifications', runId: question.runId })
    expect((await live.live()).map((run) => run.run)).toEqual([question.runId])
    expect((await live.run(question.runId))?.pending).toBeUndefined()
  },
)
