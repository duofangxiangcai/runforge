import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  RequestMethod,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common'
import { HTTP_CODE_METADATA, METHOD_METADATA } from '@nestjs/common/constants'
import { AuditStore } from '../core/audit/audit.store'
import { DocAgentService } from '../core/docs/agent/doc-agent.service'
import {
  ForeignRunError,
  NoDraftOnRunError,
  NoDraftYetError,
  NoPendingQuestionError,
  UnrelatedRunError,
} from '../core/docs/agent/doc-agent.errors'
import { UnknownRunError } from '../core/docs/agent/run-store'
import { AuthService } from '../core/governance/auth.service'
import { GovernanceService } from '../core/governance/governance.service'
import { UnknownChainError } from '../core/kb/write/draft-store'
import { ForeignChainError, UnknownDraftError } from '../core/kb/write/write-gate.service'
import { DocAgentController } from './doc-agent.controller'
import type { AbandonNotice, AbandonNoticePort } from '../core/docs/agent/abandon-notice'
import type { DocAgentOutcome, DocAgentRequest } from '../core/docs/agent/agent-shapes'
import type { SweepOutcome } from '../core/docs/agent/draft-lifecycle'
import type { DraftView } from '../core/docs/agent/draft-view'

const TOKEN = 'Bearer tok-malte'
// The operator of the sweep route. A second PERSON and not a second token of the first one, because
// the thing under test is the role: the sweep ends the runs of everybody on this instance, which is
// the one thing on this controller a caller cannot do to their own work alone.
const ADMIN_TOKEN = 'Bearer tok-ostmann'
// The SAME person, authenticated as a principal that is acting through an agent run
// (`Identity.via`). It is a second token rather than a second person because the thing under test is
// the flag and not the name: `judgeConfirmation` refuses an agent run whatever the names say.
const AGENT_TOKEN = 'Bearer tok-malte-run'
const CHAIN = 'chain-1'
const DRAFT_ID = 'draft-1'
const RUN = 'run-7'
// The service's own words, copied rather than approximated: the case below asserts that this
// sentence reaches the caller, and a paraphrase would assert that some sentence does.
const NOTHING_PENDING =
  'This run is not waiting on a question, so there is nothing for an answer to resume.'
// The same rule for the second 409: the sentence names what the caller has to send instead, so the
// case asserts THIS sentence rather than that some sentence arrived.
const TWO_TEXTS =
  'This call continues a run that was opened for a different request, and it acknowledges no ' +
  'removal report, so there is no way to tell which of the two texts is the request.'

// The write actions written out as literals rather than read off `DOC_AGENT_ACTIONS`. The module of
// Task 25 registers that same constant, so a test taking the names from it could not see a route
// auditing under a name nobody registered, and an unregistered write action is a route that 403s
// forever.
const WRITE_ACTIONS = [
  'docs.agent.request',
  'docs.agent.answer',
  'docs.agent.feedback',
  'docs.agent.authorize',
  'docs.agent.cancel',
  'docs.agent.sweep',
] as const

const DRAFT: DraftView = {
  chain: CHAIN,
  draftId: DRAFT_ID,
  // The feedback rounds this chain has spent, which `DraftView` requires: this route hands the view
  // through untouched, so a fixture missing a required field describes a draft no gate produces.
  rounds: 0,
  reviewRounds: 1,
  wiki: 'ai-workbench',
  base: '4f2b8c1d9e7a6350b1c2d3e4f5a6b7c8d9e0f1a2',
  pieces: [
    {
      path: 'notes/retry.md',
      kind: 'modified',
      content: '# Retry\n\nIt fires twice.\n',
      removedLineCount: 0,
    },
  ],
  removedLines: [],
  review: { kind: 'approved' },
}

// The canonical notice of `abandon-notice.ts`: it names the reason the run ended and the moment it
// did, because a notice that said only "something ended" would send the person back to a chain that
// no longer exists to find out which.
const NOTICE: AbandonNotice = {
  run: RUN,
  username: 'malte',
  wiki: 'ai-workbench',
  reason: 'draft-unauthorized',
  userPrompt: 'document what the retry does on the second failure',
  chain: CHAIN,
  draft: DRAFT_ID,
  at: '2026-09-11T09:00:00.000Z',
}

function agentDouble(outcome: DocAgentOutcome = { kind: 'drafted', runId: RUN, draft: DRAFT }) {
  // Every method the controller reaches, so a route added without a double fails here rather
  // than at the first call in production.
  return {
    // The parameter is declared so `mock.calls[0][0]` has a type below; the plan's double omitted
    // it, which made that assertion a compile error on an empty call tuple.
    request: jest.fn(async (_input: DocAgentRequest): Promise<DocAgentOutcome> => outcome),
    answerQuestion: jest.fn(async (): Promise<DocAgentOutcome> => outcome),
    // The parameter is the SERVICE's own, read off its signature rather than retyped: the route's
    // whole job on this method is which fields of the body reach it, and a double typed by hand
    // would still accept a call that dropped one.
    feedback: jest.fn(
      async (_input: Parameters<DocAgentService['feedback']>[0]): Promise<DocAgentOutcome> =>
        outcome,
    ),
    authorize: jest.fn(async () => ({
      kind: 'authorized' as const,
      grant: 'grant-1',
      expiresAt: '2026-09-11T00:05:00.000Z',
    })),
    dispose: jest.fn(async (): Promise<void> => undefined),
    // The operator route's own method, and the outcome it answers: what the sweep ended and what it
    // could not end. The shape is `SweepOutcome`, so a route handing back something else would not
    // compile against the double.
    sweep: jest.fn(async (): Promise<SweepOutcome> => ({ reported: [NOTICE], failed: [] })),
  }
}

function noticesDouble() {
  return {
    notify: jest.fn(async (input) => ({ ...input, at: NOTICE.at })),
    inboxOf: jest.fn(async (): Promise<AbandonNotice[]> => [NOTICE]),
  }
}

function harness(agent = agentDouble(), register = true) {
  const audit = new AuditStore()
  const governance = new GovernanceService(audit)
  if (register) governance.registerWrite(...WRITE_ACTIONS)
  const auth = new AuthService()
  auth.register('tok-malte', { username: 'malte', role: 'DE Developer', side: 'DE' })
  auth.register('tok-malte-run', {
    username: 'malte',
    role: 'DE Developer',
    side: 'DE',
    via: 'agent',
  })
  // `ADMIN_ROLE` spelled out rather than imported, for `WRITE_ACTIONS`'s reason: the route reads the
  // constant, so a test reading it too could not see the role being widened.
  auth.register('tok-ostmann', { username: 'ostmann', role: 'Admin', side: 'DE' })
  const notices = noticesDouble()
  const controller = new DocAgentController(
    auth,
    governance,
    agent as unknown as DocAgentService,
    notices as unknown as AbandonNoticePort,
  )
  return { controller, agent, notices, audit, governance }
}

describe('authentication is at the front', () => {
  it('refuses a call with no bearer before the agent is reached', () => {
    const { controller, agent } = harness()
    expect(() => controller.request({ prompt: 'document the retry' })).toThrow(
      UnauthorizedException,
    )
    expect(agent.request).not.toHaveBeenCalled()
  })

  it('takes the caller from the identity and never from the body', async () => {
    const { controller, agent } = harness()
    // The body claims to be a pipeline agent acting as somebody else. Both claims are ignored: a
    // caller that could nominate its own kind would walk straight through `UC-DOCAG-1`, and a
    // caller that could nominate its own username would name itself the opener of somebody else's
    // chain.
    await controller.request(
      { prompt: 'document the retry', caller: { kind: 'pipeline-agent', username: 'wang' } },
      TOKEN,
    )
    expect(agent.request).toHaveBeenCalledWith({
      caller: { kind: 'page', username: 'malte' },
      prompt: 'document the retry',
      verdict: undefined,
      supplied: undefined,
      acknowledgedReport: undefined,
      run: undefined,
    })
  })

  // `UC-DOCAG-5` is a TWO-CALL removal, and the second call is only reachable when it can name the
  // run whose report it acknowledges. Without the run id every call opened a fresh one, the stored
  // report was never read back, and `removalStep` could only match when the model happened to
  // repeat its own report word for word.
  it('carries the run a second removal call continues, beside the report it acknowledges', async () => {
    const { controller, agent } = harness()
    await controller.request(
      { prompt: 'that page is too detailed', acknowledgedReport: 'report-1', run: RUN },
      TOKEN,
    )
    expect(agent.request.mock.calls[0][0]).toMatchObject({
      acknowledgedReport: 'report-1',
      run: RUN,
    })
  })

  // THE OTHER TWO-CALL SHAPE, and the route dropped its second half. An answered outcome carries an
  // `answerId`, and the service now requires the acceptance to NAME it: a follow-up that continues a
  // run and names neither the report nor the answer is refused, because every follow-up on an
  // answered run names the run and reading the run id alone as a yes redrafted the old answer for a
  // second question, a correction and a retry alike. This route read every neighbouring field of
  // that body and not this one, so the one call that IS an acceptance arrived as the one shape that
  // is refused. MEASURED against the running backend on port 3002: the acceptance naming the very
  // `answerId` the question had returned answered 409 in 11 ms.
  it('carries the answer an acceptance names, so the offer of an answered run can be taken up', async () => {
    const { controller, agent } = harness()
    await controller.request(
      { prompt: 'Ja, bitte dokumentiere diese Antwort.', run: RUN, acknowledgedAnswer: 'answer-1' },
      TOKEN,
    )
    expect(agent.request.mock.calls[0][0]).toMatchObject({
      acknowledgedAnswer: 'answer-1',
      run: RUN,
    })
  })

  it('leaves the acceptance absent on a request that names no answer', async () => {
    const { controller, agent } = harness()
    await controller.request({ prompt: 'document the retry' }, TOKEN)
    expect(agent.request.mock.calls[0][0].acknowledgedAnswer).toBeUndefined()
  })
})

describe('the body this route validates on its own', () => {
  const bad: [string, (c: DocAgentController) => unknown][] = [
    ['no prompt at all', (c) => c.request({}, TOKEN)],
    ['a prompt that is not a string', (c) => c.request({ prompt: 7 }, TOKEN)],
    // A blank prompt is the one refusal that is not tidiness: an empty string presents to the
    // write path as the documentation agent AND trips the removals-only auto-approval, so it takes
    // the one path where no reviewer reads the draft at all. `admitRequest` refuses it a second
    // time as `blank-prompt`, which is what serves the lanes that do not come through here; this
    // route refuses it earlier, so no run record is opened for it.
    ['a blank prompt', (c) => c.request({ prompt: '   ' }, TOKEN)],
    ['a verdict outside the three', (c) => c.request({ prompt: 'p', verdict: 'meh' }, TOKEN)],
    ['feedback with no chain', (c) => c.feedback(DRAFT_ID, { prompt: 'p' }, TOKEN)],
    ['feedback with no prompt', (c) => c.feedback(DRAFT_ID, { chain: CHAIN }, TOKEN)],
    ['a blank draft id', (c) => c.feedback('  ', { chain: CHAIN, prompt: 'p' }, TOKEN)],
    ['a body that is not an object', (c) => c.request('prompt', TOKEN)],
    // The OPTIONAL fields, refused rather than read as absent. The MCP twin already refuses a
    // wrong-typed optional argument (`optionalStr` in `docs-agent-toolset.ts`), and one bad input
    // that is a loud refusal on one lane and a silent default on the other is two contracts for one
    // service: the caller who mis-typed `supplied` would be told nothing and would get a draft
    // authored as though they had supplied nothing at all.
    ['a supplied that is not a string', (c) => c.request({ prompt: 'p', supplied: 7 }, TOKEN)],
    [
      'an acknowledgedReport that is not a string',
      (c) => c.request({ prompt: 'p', acknowledgedReport: { id: 'r' } }, TOKEN),
    ],
    // Read as strictly as the acknowledgement above it, and for the same reason: the two are one
    // shape, so a wrong-typed value that is a refusal on one of them and a silent absence on the
    // other would be two contracts for one field. Silently absent here is worse than elsewhere: it
    // turns an acceptance into the follow-up the service refuses.
    [
      'an acknowledgedAnswer that is not a string',
      (c) => c.request({ prompt: 'p', acknowledgedAnswer: 7 }, TOKEN),
    ],
    ['a run that is not a string', (c) => c.request({ prompt: 'p', run: 7 }, TOKEN)],
    [
      'a confirmedBy that is not a string',
      (c) => c.authorize(RUN, { confirmedBy: ['wang'] }, TOKEN),
    ],
    // Not coerced either, and the direction matters: `readFeedback` reads anything but `true` as
    // "no code analysis", so a caller who sent the string 'yes' would be told nothing and would get
    // the one branch of `UC-DOCAG-6` they did not ask for.
    [
      'a needsCodeAnalysis that is not a boolean',
      (c) => c.feedback(DRAFT_ID, { chain: CHAIN, prompt: 'p', needsCodeAnalysis: 'yes' }, TOKEN),
    ],
    // The same field on the request route, read by the same function and refused the same way: one
    // spelling of a flag that is a loud refusal on one route and a silent default on the other is
    // two contracts for one service.
    [
      'a needsCodeAnalysis that is not a boolean on the request route',
      (c) => c.request({ prompt: 'p', needsCodeAnalysis: 'yes' }, TOKEN),
    ],
    // The same reading as the verdict, and for the same reason: `readFeedback` reads anything but
    // `remove` as `add`, so a caller who typed `delete` would have their removal judged as an
    // addition and told to add, with nothing anywhere saying their word was not understood.
    [
      'a direction outside the two',
      (c) => c.feedback(DRAFT_ID, { chain: CHAIN, prompt: 'p', direction: 'delete' }, TOKEN),
    ],
    [
      'a direction that is not a string',
      (c) => c.feedback(DRAFT_ID, { chain: CHAIN, prompt: 'p', direction: 1 }, TOKEN),
    ],
  ]

  it.each(bad)('refuses %s', async (_label, call) => {
    const { controller, agent } = harness()
    await expect(async () => call(controller)).rejects.toThrow(BadRequestException)
    expect(agent.request).not.toHaveBeenCalled()
    expect(agent.feedback).not.toHaveBeenCalled()
  })

  // The guard `requiredId` exists for, on the three routes that never called it. MEASURED in the
  // second live run: a whitespace DRAFT id answered 400 while a whitespace RUN id answered 404 "No
  // run " " is held here. It ended, it expired", which describes a run that once existed for an id
  // that was never one, and sends the caller looking for a history there never was. The write
  // controller calls its own on both of its segments, which is why the same input answered 400 over
  // there.
  const blankRun: [string, (c: DocAgentController) => unknown][] = [
    ['answer', (c) => c.answer('  ', { answer: 'the B2C one' }, TOKEN)],
    ['authorize', (c) => c.authorize('  ', {}, TOKEN)],
    ['cancel', (c) => c.cancel('  ', TOKEN)],
  ]

  it.each(blankRun)(
    'refuses a whitespace run id on the %s route, naming the segment',
    async (_label, call) => {
      const { controller, agent } = harness()

      const thrown: unknown = await Promise.resolve()
        .then(() => call(controller))
        .catch((err: unknown) => err)

      expect(thrown).toBeInstanceOf(BadRequestException)
      // The message names `run` and not `id`, so the caller is told WHICH segment is empty on a
      // route that also takes a body.
      expect((thrown as Error).message).toBe('"run" is required and must be a non-empty string.')
      // And the store is never asked, which is the half that produced the wrong sentence.
      expect(agent.answerQuestion).not.toHaveBeenCalled()
      expect(agent.authorize).not.toHaveBeenCalled()
      expect(agent.dispose).not.toHaveBeenCalled()
    },
  )

  it('passes a verdict it knows through untouched', async () => {
    const { controller, agent } = harness()
    await controller.request({ prompt: 'too much detail here', verdict: 'too-long' }, TOKEN)
    expect(agent.request.mock.calls[0][0]).toMatchObject({ verdict: 'too-long' })
  })

  // `UC-DOCAG-6`'s second scenario: "When the user gives feedback that needs new code analysis /
  // Then the agent implements the feedback / And the agent analyzes the code again". The USER is
  // this lane, so a route that never reads the flag makes that scenario unreachable from the only
  // front end it is about.
  it('passes the flag that sends feedback back to the code, which UC-DOCAG-6 is about', async () => {
    const { controller, agent } = harness()
    await controller.feedback(
      DRAFT_ID,
      { chain: CHAIN, prompt: 'name the retry limit', needsCodeAnalysis: true },
      TOKEN,
    )
    expect(agent.feedback).toHaveBeenCalledWith({
      caller: { kind: 'page', username: 'malte' },
      chain: CHAIN,
      id: DRAFT_ID,
      prompt: 'name the retry limit',
      needsCodeAnalysis: true,
    })
  })

  it('leaves the flag absent when the body carries none, so nothing re-reads the code by default', async () => {
    const { controller, agent } = harness()
    await controller.feedback(DRAFT_ID, { chain: CHAIN, prompt: 'shorter, please' }, TOKEN)
    expect(agent.feedback.mock.calls[0][0]).toEqual({
      caller: { kind: 'page', username: 'malte' },
      chain: CHAIN,
      id: DRAFT_ID,
      prompt: 'shorter, please',
      direction: undefined,
      needsCodeAnalysis: undefined,
    })
  })

  // WHAT THE ROUND DOES TO THE DOCUMENTATION. The direction decides the one asymmetry of
  // `UC-DOCAG-4`: a removal is allowed with no model call and an addition is judged. This route
  // read no such field, so every round arrived as an addition and a person asking for a cut paid
  // for a guideline call and was answered by a prompt telling the model to add.
  // THE SAME ASK ON THE REQUEST THAT STARTS THE WORK. The row it reaches is "documented plus
  // too-thin", which reads the code only where the pages record where the topic lives, and no page
  // of this deployment records anything: a person who says a page is too thin had no way to ask for
  // the missing part to be looked up, and had to take the rearranged draft and then spend a round of
  // feedback asking for the code.
  it('passes the request lane its own ask for a code read', async () => {
    const { controller, agent } = harness()
    await controller.request(
      { prompt: 'the deploy page says nothing about the retry limit', needsCodeAnalysis: true },
      TOKEN,
    )
    expect(agent.request.mock.calls[0][0]).toMatchObject({ needsCodeAnalysis: true })
  })

  it('leaves that ask absent on a request that carries none', async () => {
    const { controller, agent } = harness()
    await controller.request({ prompt: 'document the retry' }, TOKEN)
    expect(agent.request.mock.calls[0][0].needsCodeAnalysis).toBeUndefined()
  })

  // Re-offered across the question, exactly as `supplied` is: the run record holds the prompt and
  // the verdict and nothing else of the request, so a field it does not hold is one this route has
  // to carry again or the request loses it the moment the agent asks which system was meant.
  it('carries the ask for a code read on the answer route as well', async () => {
    const { controller, agent } = harness()
    await controller.answer(RUN, { answer: 'the B2C one', needsCodeAnalysis: true }, TOKEN)
    expect(agent.answerQuestion).toHaveBeenCalledWith({
      run: RUN,
      actor: 'malte',
      answer: 'the B2C one',
      supplied: undefined,
      needsCodeAnalysis: true,
    })
  })

  it('passes the direction of the round through, which decides the guideline gate', async () => {
    const { controller, agent } = harness()
    await controller.feedback(
      DRAFT_ID,
      { chain: CHAIN, prompt: 'take the copied block back out', direction: 'remove' },
      TOKEN,
    )
    expect(agent.feedback.mock.calls[0][0]).toMatchObject({ direction: 'remove' })
  })
})

describe('a refusal is a 200 carrying the outcome', () => {
  it('answers the union whole for a caller the agent does not admit', async () => {
    // No `runId`, because nothing ran: the refusal happens at admission, before a run record
    // exists to name.
    const refused: DocAgentOutcome = {
      kind: 'refused-caller',
      reason: 'pipeline-agent',
      detail: 'a main pipeline agent is not a caller of the documentation agent',
    }
    const { controller } = harness(agentDouble(refused))
    await expect(controller.request({ prompt: 'p' }, TOKEN)).resolves.toEqual(refused)
  })

  // Every route, and the one that is not a 200 named as what it is. The six that carry an outcome
  // answer 200 because a refusal is a member of the union rather than a status code; `cancel`
  // carries nothing at all, so 204 is the honest code there and the odd one out is asserted rather
  // than left out of the walk. `sweep` is a 200 for a neighbouring reason rather than the same one:
  // it ends things, so a bare `@Post`'s 201 would be the opposite claim, and it reports what it
  // ended, so it is not the empty 204 either.
  it('answers 200 on the six routes that carry an outcome, and 204 on the one that carries none', () => {
    const statusOf = (handler: (...args: never[]) => unknown): number => {
      const code = Reflect.getMetadata(HTTP_CODE_METADATA, handler) as number | undefined
      const method = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined
      return code ?? (method === RequestMethod.POST ? 201 : 200)
    }
    const routes = [
      'request',
      'answer',
      'feedback',
      'authorize',
      'cancel',
      'sweep',
      'notices',
    ] as const
    const codes = Object.fromEntries(
      routes.map((route) => [route, statusOf(DocAgentController.prototype[route])]),
    )
    expect(codes).toEqual({
      request: 200,
      answer: 200,
      feedback: 200,
      authorize: 200,
      cancel: 204,
      sweep: 200,
      notices: 200,
    })
  })

  // THE ONE OUTCOME OF THE THREE THAT STAYS ON THIS RULE. The agent read the material and answered
  // that there is nothing to write, which is as legitimate an answer as `not-found` and is not a
  // failure of anything, so it leaves as a 200 carrying the outcome like every other verdict here.
  it('answers 200 for an agent that had nothing to write, because nothing failed', async () => {
    const nothing: DocAgentOutcome = {
      kind: 'nothing-to-write',
      runId: RUN,
      detail: 'the change set names no piece, so it changes nothing',
    }
    const { controller } = harness(agentDouble(nothing))
    await expect(controller.request({ prompt: 'p' }, TOKEN)).resolves.toEqual(nothing)
  })

  // The two that do NOT, and the reason they are a case at all: until 2026-09-18 all three of them
  // were one kind and one status code, so a broken deployment and a model that stumbled were both
  // reported to the caller as a healthy 200 carrying a sentence nobody parses. A status code is
  // what a monitor, a proxy and a retry policy read.
  describe('the two outcomes that are not verdicts leave on a 5xx', () => {
    const UNAVAILABLE: DocAgentOutcome = {
      kind: 'unavailable',
      runId: RUN,
      detail: 'no repository directory is configured for this deployment',
    }
    const GAVE_UP: DocAgentOutcome = {
      kind: 'model-gave-up',
      runId: RUN,
      detail: 'the model did not finish writing the change: produced no result within 300000ms',
    }

    // 503 is what says "this installation cannot do the job and will not until somebody acts", and
    // that is exactly what the member means. 502 would blame an upstream that is fine.
    it('answers 503 for a deployment fault an operator has to act on', async () => {
      const { controller } = harness(agentDouble(UNAVAILABLE))
      await expect(controller.request({ prompt: 'p' }, TOKEN)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      )
    })

    // 502 says the upstream failed and this server did not, which leaves retrying on the table.
    // 503 would call an operator out to an installation with nothing wrong with it.
    it('answers 502 for a model that did not deliver, which is nobody here to blame', async () => {
      const { controller } = harness(agentDouble(GAVE_UP))
      await expect(controller.request({ prompt: 'p' }, TOKEN)).rejects.toBeInstanceOf(
        BadGatewayException,
      )
    })

    // THE OUTCOME IS THE BODY, and this is the half that would rot silently: a status code narrows
    // what a reader has to do, and it must not cost them what the agent said. Nest renders an
    // object handed to an `HttpException` as the response body verbatim, so a caller parses one
    // shape whatever the status line is, and `detail` survives.
    it.each([
      ['a deployment fault', UNAVAILABLE],
      ['a model that gave up', GAVE_UP],
    ])('carries the whole outcome as the body of %s', async (_what, outcome) => {
      const { controller } = harness(agentDouble(outcome))
      await expect(controller.request({ prompt: 'p' }, TOKEN)).rejects.toMatchObject({
        response: outcome,
      })
    })

    // ALL FOUR ROUTES THAT ANSWER AN OUTCOME, because a status vocabulary spelled once per route is
    // one that disagrees with itself. `authorize` is the route this matters most on: it is where a
    // wiki that moved is discovered, so it is the one most likely to end on something other than a
    // draft.
    it.each([
      ['request', (c: DocAgentController) => c.request({ prompt: 'p' }, TOKEN)],
      ['answer', (c: DocAgentController) => c.answer(RUN, { answer: 'the frontend' }, TOKEN)],
      [
        'feedback',
        (c: DocAgentController) => c.feedback(DRAFT_ID, { chain: CHAIN, prompt: 'p' }, TOKEN),
      ],
      ['authorize', (c: DocAgentController) => c.authorize(RUN, {}, TOKEN)],
    ])('maps the deployment fault on the %s route too', async (_route, call) => {
      const agent = agentDouble(UNAVAILABLE)
      // `authorize` answers its own union in the double, so it is pointed at the outcome here
      // rather than left answering a grant.
      agent.authorize = jest.fn(async () => UNAVAILABLE) as unknown as typeof agent.authorize
      const { controller } = harness(agent)
      await expect(call(controller)).rejects.toBeInstanceOf(ServiceUnavailableException)
    })

    // The audit sees the call the agent really answered. The mapping runs on the way OUT of
    // `govern`, so a request that ended on a deployment fault is still an `ok` row naming the
    // action: the row records what the service did, not the HTTP dress it went out in, which is the
    // same argument the error mapping outside `govern` is written for.
    it('records the call as answered rather than as a thrown error', async () => {
      const { controller, audit } = harness(agentDouble(UNAVAILABLE))
      await expect(controller.request({ prompt: 'p' }, TOKEN)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      )
      expect(audit.list().at(-1)).toMatchObject({ action: 'docs.agent.request', outcome: 'ok' })
    })
  })

  // The assertion here used to be `rejects.toThrow(/no such draft/)`, which asserted the very thing
  // the case below now forbids: that the error's own sentence reaches the caller. It was wrong
  // rather than merely outdated, because those sentences are what let a stranger tell the members of
  // this family apart, which is the whole reason the family answers 404 and not 403.
  it('maps a draft this process cannot address to a 404, which is not a gate verdict', async () => {
    const agent = agentDouble()
    agent.feedback.mockRejectedValueOnce(new UnknownDraftError('no such draft'))
    const { controller } = harness(agent)
    await expect(
      controller.feedback(DRAFT_ID, { chain: CHAIN, prompt: 'p' }, TOKEN),
    ).rejects.toBeInstanceOf(NotFoundException)
  })

  // A run is addressed the way a chain and a draft are, so it maps the way they do. The header of
  // this controller already documents "404 for a chain or draft this process cannot address", and a
  // run that ended, expired or belongs to another party is exactly that: before this mapping the
  // two errors travelled as themselves and Nest answered 500, which tells the caller that this
  // server broke rather than that their handle is stale.
  it('maps a run that ended or expired to a 404 rather than a 500', async () => {
    const agent = agentDouble()
    agent.authorize.mockRejectedValueOnce(new UnknownRunError('no run "run-7" is held here'))
    const { controller } = harness(agent)
    await expect(controller.authorize(RUN, {}, TOKEN)).rejects.toBeInstanceOf(NotFoundException)
  })

  // The last member of that family, and it was missing. MEASURED against the running backend: a
  // second round of feedback on a draft whose run had ended answered 500 with "No run here holds
  // that draft". Both of its messages say the same thing the three above say, that this process
  // cannot address what the caller named, so it maps the same way. 404 rather than 410: a chain
  // served by another instance was never here, and 410 would claim it was and is gone.
  it('maps a draft no run here holds to a 404 rather than a 500', async () => {
    const agent = agentDouble()
    agent.feedback.mockRejectedValueOnce(
      new NoDraftYetError(
        'No run here holds that draft, so there is nothing for feedback to be about.',
      ),
    )
    const { controller } = harness(agent)
    await expect(
      controller.feedback(DRAFT_ID, { chain: CHAIN, prompt: 'p' }, TOKEN),
    ).rejects.toBeInstanceOf(NotFoundException)
  })

  // 404 and not 403, for `ForeignChainError`'s reason: a 403 tells a stranger holding an id that the
  // run is real and that there is somebody else to go looking for.
  it('maps a run another party asked for to the same 404, naming neither party', async () => {
    const agent = agentDouble()
    agent.answerQuestion.mockRejectedValueOnce(new ForeignRunError('a run belongs to its party'))
    const { controller } = harness(agent)
    await expect(controller.answer(RUN, { answer: 'the B2C one' }, TOKEN)).rejects.toBeInstanceOf(
      NotFoundException,
    )
  })

  // The member of that family that is NOT a 404, and it used to be no member at all. MEASURED
  // against the running backend: an answer sent to a run with nothing pending answered 500
  // "Internal server error", so a plain double submit read as a server fault and the service's own
  // sentence never left the process. 409 rather than 404 because the run is here and is the
  // caller's own: it is only not in the state the call assumes, which is what the controller's
  // error paragraph now says. The MESSAGE is asserted too, because carrying it is half the point.
  it('maps an answer to a run with nothing pending to a 409 that carries the sentence', async () => {
    const agent = agentDouble()
    agent.answerQuestion.mockRejectedValueOnce(new NoPendingQuestionError(NOTHING_PENDING))
    const { controller } = harness(agent)

    const thrown: unknown = await controller
      .answer(RUN, { answer: 'the B2C one' }, TOKEN)
      .catch((err: unknown) => err)

    expect(thrown).toBeInstanceOf(ConflictException)
    expect((thrown as ConflictException).message).toBe(NOTHING_PENDING)
  })

  // THE PROPERTY THE STATUS CODE CANNOT SEE, and the one this whole family exists for. All six
  // already answered 404, and the second live run measured that their BODIES still told a caller
  // which of the six it was: a foreign run answered "A run belongs to the party that asked for it",
  // an unknown one "No run ... is held here. It ended, it expired", and after the owner deleted the
  // run the very same id flipped from the first sentence to the second for the same caller. That is
  // an oracle for "this id is a live run of somebody else", which is exactly what choosing 404 over
  // 403 was meant to withhold.
  //
  // One route and one caller for all six on purpose: what has to hold is that THIS caller, on THIS
  // route, cannot tell them apart. The bodies are compared byte for byte, because a paraphrase is
  // how the leak would come back.
  it('answers one byte-identical body for every member of the 404 family', async () => {
    const family: Error[] = [
      new UnknownRunError(
        'No run "run-7" is held here. It ended, it expired, or this process is not the one that ' +
          'started it.',
      ),
      new ForeignRunError(
        'A run belongs to the party that asked for it, and this call is not from that party. The ' +
          'refusal names neither party: a run id is a handle, not a permission.',
      ),
      new UnknownChainError('No chain "chain-1" was opened, so there is nothing to draft in it.'),
      new UnknownDraftError('The chain "chain-1" holds no draft "draft-1".'),
      new ForeignChainError('A chain belongs to the party that opened it.'),
      new NoDraftYetError('No run here holds that draft, so there is nothing for feedback.'),
    ]

    const bodies: string[] = []
    for (const err of family) {
      const agent = agentDouble()
      agent.authorize.mockRejectedValueOnce(err)
      const { controller } = harness(agent)

      const thrown: unknown = await controller.authorize(RUN, {}, TOKEN).catch((e: unknown) => e)

      expect(thrown).toBeInstanceOf(NotFoundException)
      // The sentence the service wrote does not travel, whichever of the six it was.
      expect((thrown as Error).message).not.toContain(err.message)
      bodies.push((thrown as Error).message)
    }

    expect(new Set(bodies).size).toBe(1)
    // And the one body is still worth reading: it names what the caller can do, which is the same
    // thing in all six cases and is why saying it leaks nothing.
    expect(bodies[0]).toContain('POST /api/docs-agent/requests')
  })

  // THE HALF THAT MUST NOT BE LOST WITH IT. The body says one thing for six facts; the audit row is
  // where the difference is kept, and it is kept because the mapping happens OUTSIDE `govern` now.
  // With the mapping inside, the row was built from the HTTP exception, so the constant above would
  // have overwritten the only durable record of which refusal it was.
  it('keeps in the audit row the difference it withholds from the body', async () => {
    const foreign =
      'A run belongs to the party that asked for it, and this call is not from that party.'
    const agent = agentDouble()
    agent.authorize.mockRejectedValueOnce(new ForeignRunError(foreign))
    const { controller, audit } = harness(agent)

    await controller.authorize(RUN, {}, TOKEN).catch(() => undefined)

    const row = audit.list().at(-1)
    expect(row?.outcome).toBe('error')
    expect(row?.detail).toMatchObject({ message: foreign, errorClass: 'ForeignRunError' })
  })

  // MAJOR 2 of the second run. `authorize` on a LIVE run of the caller that has produced no draft
  // answered 404 with "This run has produced no draft", and four milliseconds later a 409 on the
  // same run proved it was addressable and theirs the whole time. It is the shape the controller
  // reserves 409 for, word for word, and a front end mapping 404 to "your run is gone" dropped a run
  // the person could still authorize once the draft arrived.
  it('maps an own run that holds no draft yet to a 409 that carries the sentence', async () => {
    const noDraft =
      'This run has produced no draft yet, so there is nothing to authorize. The run is still ' +
      'yours and still open.'
    const agent = agentDouble()
    agent.authorize.mockRejectedValueOnce(new NoDraftOnRunError(noDraft))
    const { controller } = harness(agent)

    const thrown: unknown = await controller.authorize(RUN, {}, TOKEN).catch((err: unknown) => err)

    expect(thrown).toBeInstanceOf(ConflictException)
    expect(thrown).not.toBeInstanceOf(NotFoundException)
    // The sentence travels here, unlike the 404 family's, and that is the line rather than an
    // inconsistency: only the party the run belongs to reaches this code, because `authorize` asks
    // `requireRequester` before it looks for a draft.
    expect((thrown as ConflictException).message).toBe(noDraft)
  })

  // The second 409, and the one that is about the BODY: the run is here and is the caller's own,
  // and the call carries both the run's request and a prompt of its own. It is refused rather than
  // read as either, and the sentence that says which of the two to send travels with it.
  it('maps a call that continues a run with a second text to a 409 that says what to send', async () => {
    const agent = agentDouble()
    agent.request.mockRejectedValueOnce(new UnrelatedRunError(TWO_TEXTS))
    const { controller } = harness(agent)

    const thrown: unknown = await controller
      .request({ prompt: 'Yes, please document this answer.', run: RUN }, TOKEN)
      .catch((err: unknown) => err)

    expect(thrown).toBeInstanceOf(ConflictException)
    expect((thrown as ConflictException).message).toBe(TWO_TEXTS)
  })
})

describe('the governance envelope', () => {
  it('audits every route under its own action, as the caller', async () => {
    const { controller, audit } = harness()
    await controller.request({ prompt: 'p' }, TOKEN)
    await controller.feedback(DRAFT_ID, { chain: CHAIN, prompt: 'p' }, TOKEN)
    await controller.notices(TOKEN)
    expect(audit.list().map((row) => row.action)).toEqual([
      'docs.agent.request',
      'docs.agent.feedback',
      'docs.agent.notices',
    ])
    expect(audit.list().every((row) => row.actor === 'malte')).toBe(true)
    // Never the prompt: an audit row is read by everyone who can read the log, and the prompt is
    // the user's free text.
    expect(audit.list()[0].target).toBeUndefined()
    expect(audit.list()[1].target).toBe(`${CHAIN}/${DRAFT_ID}`)
  })

  it('is refused forever when the write action was never registered', async () => {
    const { controller } = harness(agentDouble(), false)
    await expect(controller.request({ prompt: 'p' }, TOKEN)).rejects.toThrow(ForbiddenException)
  })
})

describe('the abandon inbox', () => {
  it('resumes a run by id on the answer route, and audits under its own verb', async () => {
    const { controller, agent, audit } = harness()

    await controller.answer(RUN, { answer: 'the B2C one' }, TOKEN)

    expect(agent.answerQuestion).toHaveBeenCalledWith({
      run: RUN,
      actor: 'malte',
      answer: 'the B2C one',
      supplied: undefined,
    })
    expect(audit.list().at(-1)?.action).toBe('docs.agent.answer')
  })

  it('refuses an answer route call that carries no answer', async () => {
    const { controller } = harness()

    // Wrapped in a thunk, like the body table above: the route validates BEFORE it reaches the
    // envelope, so a missing answer throws synchronously and never becomes a rejected promise.
    await expect(async () => controller.answer(RUN, {}, TOKEN)).rejects.toBeInstanceOf(
      BadRequestException,
    )
  })

  it('authorizes the draft of a run, with the caller as the confirmer by default', async () => {
    const { controller, agent, audit } = harness()

    await controller.authorize(RUN, {}, TOKEN)

    // The collapsed reading of `UC-KNOW-10` on the page lane: the person who asked is the person
    // who decides, and the chain was opened under the service actor so the gate accepts them.
    expect(agent.authorize).toHaveBeenCalledWith({
      run: RUN,
      actor: 'malte',
      confirmedBy: 'malte',
      viaAgent: false,
    })
    expect(audit.list().at(-1)?.action).toBe('docs.agent.authorize')
  })

  // The flag is the gate's FIRST question about a confirmation (`judgeConfirmation`), and it has to
  // be SET by the route: an agent run that omits it is judged as a person and its own forced draft
  // becomes self-confirmable. `kb-write.controller.ts` reads the same field of the same identity on
  // its own authorize route; a constant here would be the one seam that answers it differently.
  it('reports an authorizing caller acting through an agent run, as the write route does', async () => {
    const { controller, agent } = harness()

    await controller.authorize(RUN, {}, AGENT_TOKEN)

    expect(agent.authorize).toHaveBeenCalledWith({
      run: RUN,
      actor: 'malte',
      confirmedBy: 'malte',
      viaAgent: true,
    })
  })

  it('ends a run on the cancel route and audits it as a write', async () => {
    const { controller, agent, audit } = harness()

    await controller.cancel(RUN, TOKEN)

    expect(agent.dispose).toHaveBeenCalledWith({ run: RUN, actor: 'malte' })
    expect(audit.list().at(-1)?.action).toBe('docs.agent.cancel')
  })

  // THE SWEEP HAD NO CALLER AT ALL in the production code, and three things followed from that one
  // gap: `DOC_AGENT_RUN_TTL_MS` was parsed into an option nothing consulted, the chain and the
  // fetch-only clone of every abandoned run stayed on this host forever, and the inbox read by the
  // route below could only ever answer `[]`, since the sweep alone writes a notice. The schedule is
  // still `WP-40.7`'s; this is the operator trigger the service's own comment already named.
  it('runs the sweep for an operator and audits it under its own write verb', async () => {
    const { controller, agent, audit } = harness()

    await expect(controller.sweep(ADMIN_TOKEN)).resolves.toEqual({
      reported: [NOTICE],
      failed: [],
    })

    expect(agent.sweep).toHaveBeenCalledTimes(1)
    // No instant and no TTL from the caller: both belong to the deployment, and a caller-chosen now
    // would let one call end every run that exists.
    expect(agent.sweep).toHaveBeenCalledWith()
    const row = audit.list().at(-1)
    expect(row?.action).toBe('docs.agent.sweep')
    expect(row?.actor).toBe('ostmann')
    expect(row?.outcome).toBe('ok')
    // The sweep names no single run, so there is no target to record.
    expect(row?.target).toBeUndefined()
  })

  // The one route here a role decides. Every other write is bounded to the caller's own run
  // (`requireRequester`, and `cancel` is a person ending their own work), while this one takes no
  // run id and ends everybody's: open to any authenticated caller it would be a one-call way to end
  // a colleague's pending draft, with the notice telling them the agent had given up on it.
  it('refuses a developer, so one authenticated caller cannot end everyone runs', async () => {
    const { controller, agent } = harness()

    await expect(async () => controller.sweep(TOKEN)).rejects.toBeInstanceOf(ForbiddenException)
    expect(agent.sweep).not.toHaveBeenCalled()
  })

  // The refusal is RECORDED and not only thrown: somebody holding a valid token and calling an
  // admin-only write is what a compliance reviewer is looking for, and a log that keeps only what
  // succeeded cannot show it. The envelope cannot record it, because the role is decided before
  // there is anything to run.
  it('records the refused sweep as a denied write, naming the caller who tried', async () => {
    const { controller, audit } = harness()

    await expect(async () => controller.sweep(TOKEN)).rejects.toBeInstanceOf(ForbiddenException)

    expect(audit.list().at(-1)).toMatchObject({
      action: 'docs.agent.sweep',
      actor: 'malte',
      outcome: 'denied',
    })
  })

  it('refuses an unauthenticated sweep before the role is looked at', async () => {
    const { controller, agent } = harness()
    expect(() => controller.sweep()).toThrow(UnauthorizedException)
    expect(agent.sweep).not.toHaveBeenCalled()
  })

  it('reads the caller own inbox and takes no username from anywhere else', async () => {
    const { controller, notices } = harness()
    await expect(controller.notices(TOKEN)).resolves.toEqual([NOTICE])
    expect(notices.inboxOf).toHaveBeenCalledWith('malte')
    // The route has one parameter and it is the header. A `?username=` would let any authenticated
    // caller read another person's ended runs, and a notice names a wiki, a page and a request.
    expect(DocAgentController.prototype.notices).toHaveLength(1)
  })
})
