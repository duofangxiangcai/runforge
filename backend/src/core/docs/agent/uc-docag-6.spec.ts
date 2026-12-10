import { ucScenario } from '../../testing/uc-scenario'
import { corpusPage, docAgentGateSpy, type DocAgentGateSpy } from '../../testing/doc-agent-gate'
import { DOC_AGENT_ACTOR } from './admission'
import { DEFAULT_MODEL_IDLE_MS, DEFAULT_MODEL_TIMEOUT_MS } from './doc-agent.options'
import { DocAgentService } from './doc-agent.service'
import { draftViewOf } from './draft-view'
import { CHANGE_SET_SYSTEM } from './change-set-prompt'
import { GUIDELINE_SYSTEM } from './guideline-prompt'
import { InMemoryAbandonNotices } from './abandon-notice'
import { InMemoryRunStore } from './run-store'
import { NodeWorkspaceFiles } from './workspace-files'
import type { DocAgentOutcome } from './agent-shapes'
import type {
  CodeAnalysisOutcome,
  CodeAnalysisPort,
  CodeAnalysisRequest,
} from './code-analysis.port'
import type { FeedbackInput } from './intent'
import type { CorpusPage, Draft } from '../../kb/write/write-shapes'
import type { WriteCorpusPort } from '../../kb/write/write-corpus'
import type { TextGenerationService } from '../../textgen/textgen.service'

// `UC-DOCAG-6`, the feedback scenario. The other scenario of this use-case, "The user sees the
// draft after it passes the review" (anchor `85e43a43`), is APPENDED to this file by Task 17, the
// task that returns a reviewed draft to the user. Until it lands, `UC-DOCAG-6` reads INCOMPLETE at
// the consistency gate, and that is the state this task leaves it in on purpose: a
// `ucScenario.pending` standing in for Task 17's scenario would make that scenario AMBIGUOUS the
// moment Task 17 claims it, which is the worse of the two.
//
// The anchor below was read from `npx ts-node src/harness/uc-runner/cli.ts --package WP-40.5
// --stubs` and must be read from it again if the scenario line is ever edited.
//
// Claimed over `DocAgentService.feedback` and not over `readFeedback`. The Then clauses are about
// the AGENT ("the agent implements the feedback", "the agent analyzes the code again"), and a test
// that handed `readFeedback` an object and compared the result with the same object would assert
// its own fixture: it cannot fail, and neither clause would be claimed by it. The reader's own
// cases are unit tests and live in `intent.spec.ts`.

const WIKI = 'ai-workbench'
const PAGE = 'notes/retry.md'
const PERSON = 'malte'
const BODY = '# Retry\n\nThe retry notes live here.\n'
const CORPUS: CorpusPage[] = [corpusPage(WIKI, PAGE, BODY)]

const FEEDBACK = 'name the retry limit the code actually uses'
const LIMIT_LINE = 'The service gives up after two attempts.'

// What the agent has staged for the draft the user is looking at, and what the revision leaves in
// the workspace. Both are APPENDS to the page the corpus already holds, which is what the gate
// spy's workspace models; a change above the end would fail inside the fixture rather than inside
// an assertion.
const SHOWN = `${BODY}\nThe service retries a failed call.\n`
const REVISED = `${SHOWN}${LIMIT_LINE}\n`

class RecordingCodeAnalysis implements CodeAnalysisPort {
  readonly requests: CodeAnalysisRequest[] = []

  async analyze(request: CodeAnalysisRequest): Promise<CodeAnalysisOutcome> {
    this.requests.push(request)
    return { kind: 'analyzed', notes: LIMIT_LINE, roots: ['/srv/repos/sampleapp-b2c-service'] }
  }
}

// One model, two asks. The guideline gate is told apart by its own system prompt and by nothing
// else, so the fake never has to know the name of the drafting prompt; every other ask on this lane
// is the change set the agent applies.
function modelWriting(content: string) {
  const asked: { system: string; userText: string }[] = []
  const generate = async (system: string, userText: string): Promise<string> => {
    asked.push({ system, userText })
    return system === GUIDELINE_SYSTEM
      ? '{"verdict": "allowed"}'
      : JSON.stringify({ pieces: [{ kind: 'write', path: PAGE, content }] })
  }
  return { asked, textgen: { generate } as unknown as TextGenerationService }
}

// The two collaborators feedback must not reach. Feedback resumes a run that already holds a chain
// and a draft, so a lane that started searching the knowledge base or answering a question would be
// proving something else. A proxy rather than a hand-written object, because naming methods on
// either of them here would be a second and possibly wrong statement about their shape.
const unreachable = (what: string) =>
  new Proxy(
    {},
    {
      get: () => (): never => {
        throw new Error(`${what} is not reached by feedback`)
      },
    },
  ) as never

// The argument order is the constructor of `doc-agent.service.ts` (Task 24), copied from it rather
// than from the contract's injection list, which is alphabetical and not positional: the write gate,
// WRITE_CORPUS, KbReadService, the AnswerLane, TextGenerationService, CODE_ANALYSIS, RUN_STORE,
// ABANDON_NOTICES, the workspace files and DOC_AGENT_OPTIONS. Read it there if it has moved; nothing
// in this claim depends on the order except this call.
function agentOn(
  spy: DocAgentGateSpy,
  runs: InMemoryRunStore,
  code: CodeAnalysisPort,
  textgen: TextGenerationService,
): DocAgentService {
  const corpus: WriteCorpusPort = {
    pages: async () => CORPUS,
    page: async (wiki, path) => CORPUS.find((page) => page.wiki === wiki && page.path === path),
  }
  return new DocAgentService(
    spy.gate,
    corpus,
    unreachable('the knowledge base'),
    unreachable('the answer lane'),
    textgen,
    code,
    runs,
    new InMemoryAbandonNotices(),
    new NodeWorkspaceFiles(),
    {
      wiki: WIKI,
      runTtlMs: 60_000,
      modelTimeoutMs: DEFAULT_MODEL_TIMEOUT_MS,
      modelIdleMs: DEFAULT_MODEL_IDLE_MS,
      now: () => Date.now(),
      newRunId: () => 'run-1',
    },
  )
}

// The Given: a draft the agent has already shown to the user. Built through the gate and the run
// store rather than through `request()`, because what this scenario starts from is a user looking
// at a draft; a second trip through the request lane would put the first half of another use-case
// inside this claim. Everything here is real except the wiki behind the workspace: a real chain, a
// real page in its tree, a real draft off the gate, and the run recorded as `request()` records it.
async function shownDraft(spy: DocAgentGateSpy, runs: InMemoryRunStore) {
  const chain = await spy.gate.openChain({ wiki: WIKI, actor: DOC_AGENT_ACTOR })
  await new NodeWorkspaceFiles().write(chain.root, PAGE, SHOWN)
  const first = await spy.gate.draft({ chain: chain.chain, actor: DOC_AGENT_ACTOR })
  if (first.kind !== 'drafted') throw new Error(`the chain answered "${first.kind}"`)

  const run = await runs.openRun({
    caller: 'page',
    requestedBy: PERSON,
    openedBy: DOC_AGENT_ACTOR,
    wiki: WIKI,
    userPrompt: 'document what the retry does',
  })
  await runs.holdDraft(run.run, { chain: chain.chain, id: first.draft.id })
  return { run: run.run, chain: chain.chain, draftId: first.draft.id }
}

interface Revision {
  outcome: DocAgentOutcome
  code: RecordingCodeAnalysis
  // Every call the round made to the model, which is how the material it was handed is asserted
  // below. The guideline gate uses the same double, so a reader of this field filters by system.
  asked: { system: string; userText: string }[]
  gateFeedback: jest.SpyInstance
  shown: { run: string; chain: string; draftId: string }
  dispose(): void
}

// `FeedbackInput.text` is optional, because a front end may send a round with nothing in it and
// `readFeedback` answers that case. This helper is not that case: both calls below name the
// feedback, and `DocAgentService.feedback` requires a `prompt` because a blank one is refused at the
// admission boundary. So the text is required HERE rather than defaulted at the call to the service,
// which would hand the agent an empty request and claim the refusal lane by accident.
async function reviseWith(feedback: FeedbackInput & { text: string }): Promise<Revision> {
  const spy = docAgentGateSpy(CORPUS)
  const gateFeedback = jest.spyOn(spy.gate, 'feedback')
  const runs = new InMemoryRunStore({ newRunId: () => 'run-1' })
  const shown = await shownDraft(spy, runs)
  const code = new RecordingCodeAnalysis()
  const model = modelWriting(REVISED)
  const outcome = await agentOn(spy, runs, code, model.textgen).feedback({
    // A draft is addressed by the pair, not by the run: two chains can hold a byte-identical draft,
    // and an id alone would spend one chain's round on the other's draft.
    caller: { kind: 'page', username: PERSON },
    chain: shown.chain,
    id: shown.draftId,
    prompt: feedback.text,
    needsCodeAnalysis: feedback.needsCodeAnalysis,
  })
  return { outcome, code, gateFeedback, shown, asked: model.asked, dispose: () => spy.dispose() }
}

ucScenario(
  {
    uc: 'UC-DOCAG-6',
    anchor: '95609215',
    scenario: 'Feedback on the shown draft revises it',
  },
  async () => {
    // "Given a draft that the agent showed to the user / When the user gives feedback that needs
    // new code analysis / Then the agent implements the feedback / And the agent analyzes the code
    // again."
    const revision = await reviseWith({
      text: FEEDBACK,
      direction: 'add',
      needsCodeAnalysis: true,
    })
    try {
      // "And the agent analyzes the code again": once, and about what the user asked for. The topic
      // carries the words of the feedback, so an analysis that re-ran the original request would
      // fail here rather than look like a second look at the code.
      expect(revision.code.requests).toHaveLength(1)
      expect(revision.code.requests[0].topic).toContain(FEEDBACK)

      // "Then the agent implements the feedback": one round on the chain the run holds, under the
      // name that opened it, and a NEW draft out of it. A draft id is the content hash over
      // `(wiki, base, patch)`, so an agent that recorded the feedback and staged nothing would come
      // back with the id it was given.
      expect(revision.gateFeedback).toHaveBeenCalledTimes(1)
      // `text` is the words of THIS round, and it is asserted rather than tolerated: the reviewer
      // of the revision reads them, so a round that spent the budget without carrying them would
      // have the revision judged against the sentence the chain was opened with.
      expect(revision.gateFeedback).toHaveBeenCalledWith({
        chain: revision.shown.chain,
        id: revision.shown.draftId,
        actor: DOC_AGENT_ACTOR,
        text: FEEDBACK,
      })

      // And it implements it ON THE DRAFT, which the material has to say. The lane merges the draft
      // with the corpus into one list (`mergePages`), so the page below is in the prompt either way
      // and the only question is what the prompt calls it. MEASURED on four live rounds out of
      // four, under the corpus heading: the model read its own uncommitted text as stored
      // documentation and the notes told the person the page "already exists in the knowledge
      // base". The corpus heading must therefore be absent here, because this wiki holds one page
      // and the draft is that page one round on.
      // The FIRST authoring call, which is the round itself. The repair rounds behind it hand over
      // the same pages under `findings`, and the renderer reads a repair round as all-draft
      // without being told, so they prove nothing about this seam.
      const authoring = revision.asked.filter((call) => call.system === CHANGE_SET_SYSTEM)
      expect(authoring.length).toBeGreaterThan(0)
      expect(authoring[0].userText).toContain('The draft as it stands')
      expect(authoring[0].userText).not.toContain('The pages as the knowledge base stored them')
      expect(revision.outcome.kind).toBe('drafted')
      if (revision.outcome.kind !== 'drafted') throw new Error('unreachable')
      expect(revision.outcome.draft.draftId).not.toBe(revision.shown.draftId)

      // And what the analysis found is what the user gets back, which is the difference between
      // implementing the feedback and answering it.
      expect(revision.outcome.draft.pieces).toEqual([
        { path: PAGE, kind: 'modified', content: REVISED, removedLineCount: 0 },
      ])
    } finally {
      revision.dispose()
    }

    // The analysis is CONDITIONAL, and that is the half that makes "again" mean anything: the same
    // feedback with no declared need for the code runs none at all. Without this the claim would
    // pass against an agent that analyzes on every round, which is a workspace run per revision
    // that nobody asked for.
    const withoutCode = await reviseWith({ text: FEEDBACK, direction: 'add' })
    try {
      expect(withoutCode.code.requests).toEqual([])
      expect(withoutCode.gateFeedback).toHaveBeenCalledTimes(1)
    } finally {
      withoutCode.dispose()
    }
  },
)

const reviewed: Draft = {
  chain: 'chain-2',
  id: 'draft-9',
  wiki: 'general-wiki',
  base: '9ab1c2d',
  patch: ['--- a/a.md', '+++ b/a.md', '@@ -1,1 +1,1 @@', '-old', '+new', ''].join('\n'),
  files: [{ path: 'a.md', kind: 'modified', addedLines: 1, removedLines: 1 }],
  pages: [{ path: 'a.md', content: 'new\n' }],
  rounds: 0,
  reviewRounds: 1,
  review: { kind: 'approved' },
  class: { kind: 'free' },
  checks: [],
  capped: false,
  createdAt: '2026-09-11T00:00:00.000Z',
}

ucScenario(
  {
    uc: 'UC-DOCAG-6',
    anchor: '85e43a43',
    scenario: 'The user sees the draft after it passes the review',
  },
  () => {
    const view = draftViewOf(reviewed)

    // The user gets the draft itself: the identity the second call authorizes (`UC-KNOW-10`), the
    // verdict that let it through, and every piece it changes. Not a summary of it, which is what
    // "nothing lands in a shape I never saw" rules out.
    expect(view).toMatchObject({
      chain: 'chain-2',
      draftId: 'draft-9',
      review: { kind: 'approved' },
    })
    expect(view.pieces).toEqual([
      { path: 'a.md', kind: 'modified', content: 'new\n', removedLineCount: 1 },
    ])
    expect(view.removedLines).toEqual(['old'])
  },
)
