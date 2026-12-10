import {
  BadGatewayException,
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  GoneException,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  NotFoundException,
  Param,
  Post,
  ServiceUnavailableException,
} from '@nestjs/common'
import { ABANDON_NOTICES } from '../core/docs/agent/abandon-notice'
import { DOC_AGENT_ACTIONS } from '../core/docs/agent/doc-agent-actions'
import { DocAgentService } from '../core/docs/agent/doc-agent.service'
import {
  ForeignRunError,
  NoDraftOnRunError,
  NoDraftYetError,
  NoPendingQuestionError,
  UnrelatedRunError,
} from '../core/docs/agent/doc-agent.errors'
import { UnknownProjectWikiError } from '../core/docs/agent/doc-agent.options'
import { DOC_VERDICTS, FEEDBACK_DIRECTIONS } from '../core/docs/agent/intent'
import { UnknownRunError } from '../core/docs/agent/run-store'
import { AuthService } from '../core/governance/auth.service'
import { ADMIN_ROLE } from '../core/governance/demo-accounts'
import { GovernanceService } from '../core/governance/governance.service'
import { UnknownChainError } from '../core/kb/write/draft-store'
import {
  ForeignChainError,
  UnknownDraftError,
  WorkspaceGoneError,
} from '../core/kb/write/write-gate.service'
import type { AbandonNoticePort } from '../core/docs/agent/abandon-notice'
import type { DocAgentCaller, DocAgentOutcome } from '../core/docs/agent/agent-shapes'
import type { DocVerdict, FeedbackDirection } from '../core/docs/agent/intent'
import type { Identity } from '../core/governance/identity'
import { Access } from '../core/governance/access.decorator'

// The page of the documentation agent, as SEVEN routes over `DocAgentService` (`UC-DOCAG-1`'s
// second scenario, `UC-KNOW-8`'s first, `UC-KNOW-10`'s second and third): four POSTs that carry one
// request each (`requests`, `requests/:run/answer`, `drafts/:id/feedback`,
// `requests/:run/authorize`), the DELETE that ends a run before the sweep would, the POST that IS
// that sweep (`sweep`, the one operator route), and the GET that collects the abandon notices. It
// is the lane where the caller is a PERSON, and three rules follow from that, each of them a rule
// about failing closed:
//
//   1. **The bearer resolves first, synchronously**, before the body is looked at and before the
//      envelope, the way `kb-write.controller.ts` does it. The authenticated identity is also the
//      only source of the caller the agent admits on: `{ kind: 'page', username }`. A caller that
//      could send its own kind would walk past `UC-DOCAG-1` by typing a word, and a caller that
//      could send its own username would nominate whoever it liked as the party the gate later
//      refuses to accept a confirmation from.
//   2. **Every route runs inside `GovernanceService.govern`**, the six writes with `write: true`
//      and their own action from `DOC_AGENT_ACTIONS`. `DocAgentApiModule` registers exactly those
//      six, so a route whose action is missing from the list is refused by the envelope rather
//      than silently permitted. `notices` is the one read: it returns what the sweep already
//      recorded, and registering it would widen the allow-list for nothing.
//   3. **The body is validated here, by hand**, because this app installs no global validation pipe.
//
// **A blank prompt is refused at the boundary, and that is not tidiness.** `userPrompt === undefined`
// is the caller test in three places of the write path: an empty string presents to the reviewer as
// the documentation agent AND satisfies the removals-only auto-approval of `UC-DOCGL-3`, so a blank
// request would take the one path where no reviewer reads the draft at all. `admitRequest` refuses
// it as well, with the `blank-prompt` reason; refusing it here keeps a run record from being opened
// for a request that was never one.
//
// **A refusal is a 200 carrying the outcome**, exactly as the write path next door answers its own
// unions. `DocAgentOutcome` has a member for each thing the agent can end a request with, and only
// some of them create anything at all, so a status code per member would be a second vocabulary for
// one union and the answer lane would have to invent a code for "here is your answer, nothing
// changed". A REFUSAL IS A VERDICT, though, and the two 5xx members below are not refusals of
// anything: see the paragraph on them, which is this rule applied and not an exception carved out
// of it. Hence `@HttpCode(HttpStatus.OK)` on all five POSTs: a bare `@Post` answers 201, which
// would claim a creation for a refused caller and for a question. `sweep` answers 200 for the
// neighbouring reason rather than the same one: it ends things, so 201 would be the opposite claim,
// and it reports what it ended, so it is not the empty 204 either. `cancel` is the one route that
// carries no outcome at all, so it answers 204 rather than an empty 200.
//
// The exceptions in the other direction are few and none of them is a verdict: 401 for
// authentication, 403 for the one route a role decides (`sweep`), 400 for a body whose arguments do
// not hold together, 404 for a chain, a draft or a run this process cannot address, 409 for a run it
// can address and that is the caller's own but is not in the state the call assumes, 410 for a
// workspace it no longer holds.
//
// **TWO OF THE OUTCOMES LEAVE ON A 5XX ALL THE SAME, and they are the same exception and not a new
// rule**: neither of them is a verdict either. The rule above is about a request the agent DECIDED
// something about, and these two are the agent failing to reach a decision at all. Since 2026-09-18
// `DocAgentOutcome` says which of the three ways that happened (`agent-shapes.ts`), and the three
// were one kind called `unavailable` before that, so this whole paragraph could only ever have said
// 200 about them: one code over three meanings would have been a lie about two of them whichever
// code it was.
//
//   * `unavailable` is **503**. It means the deployment cannot do the job: the knowledge base could
//     not be searched, no code root is configured, no analysis is bound, the workspace call is not
//     there. An operator has to act, the next request will fail the same way until they do, and 503
//     is the one code that says exactly that to a monitor, a proxy and a person at once. A 200 here
//     is how a broken installation stays green on every dashboard that watches this route.
//   * `model-gave-up` is **502**. This service is a gateway onto a model, and the model did not
//     deliver: its budget ran out, the CLI died, or what came back could not be used. 502 says the
//     upstream failed and this server did not, which is the true sentence and the one that leaves
//     retrying on the table. Not 504, which would claim the timeout half and misdescribe an answer
//     that arrived and was unusable. Not 503, because nothing here is down and an operator called
//     out to this has nothing to fix.
//   * `nothing-to-write` is **200**, under the rule above and not as an exception to it. The agent
//     read the material and concluded there is nothing to write, or a draft's wiki moved and the
//     disagreement could not be settled. Nothing failed anywhere, so a 5xx would be a false alarm
//     and a 4xx would blame the caller for an answer that is as legitimate as `not-found` or
//     `documented`, both of which are 200 on this route.
//
// **THE BODY IS THE OUTCOME IN ALL THREE CASES.** The two exceptions carry the outcome object
// itself, so a caller parses one shape whatever the status line says and the `detail` sentence
// survives: a status code narrows what a reader has to do, and it must not cost them what the agent
// said. That is `answeredOutcome` below, applied on the way out of `run` rather than inside it, for
// the same reason the error mapping is out there: the audit row records the call the agent really
// answered and not the HTTP dress it went out in.
//
// **WHERE THE LINE BETWEEN 404 AND THE OTHER TWO RUNS, because the vocabulary above does not say it
// and the second live run found the code on the wrong side of it twice.** A 409 or a 410 admits that
// the thing named is real, so it may be answered only where the caller has ALREADY been proved to be
// the party: the code path passed `requireRequester` (or opened the chain itself) before the state
// was looked at. Everywhere else the answer is the 404, whatever the reason: it does not exist, it
// ended, it is somebody else's. That is one rule and it decides both halves at once, which is why it
// is written here rather than argued once per error class in `asHttpError`.
//
// Two consequences worth naming, since each of them looks like a contradiction until the rule is
// read:
//
//   * A run of the caller's own that holds no draft yet is a 409 (`NoDraftOnRunError`), not the 404
//     it used to be, and the same sentence for a run this process does not hold stays a 404. The
//     stranger never reaches the 409, so it discloses nothing.
//   * **A run named in the BODY can only ever answer 409, never the 404 this paragraph promises for
//     an unaddressable run**, and this comment used to claim otherwise. `resumedRun` drops a run id
//     that is unknown AND one that is another party's without distinguishing them
//     (`doc-agent.service.ts`), and `requireOneRequest` then refuses the call for carrying two texts.
//     Telling those apart on this route would be the same oracle as above with the id in a different
//     place, so the collapse is deliberate and the paragraph is what was wrong. MEASURED: a request
//     naming `f9-made-up-run` answered 409 in 3 ms, byte-identical to the answer for a real run of
//     another person.
@Controller('docs-agent')
export class DocAgentController {
  constructor(
    private readonly auth: AuthService,
    private readonly governance: GovernanceService,
    private readonly agent: DocAgentService,
    // The inbox is read straight off the port rather than through a pass-through method on the
    // service: the read side of `AbandonNoticePort` is `inboxOf(username)` and nothing about it
    // needs the agent. `DocAgentApiModule` binds the token, so both the sweep that writes a notice
    // and this route that collects one address the same instance.
    //
    // `inbox` and not `notices`: the route below is named `notices`, and a parameter property of
    // that name would be assigned onto the instance in the constructor and SHADOW the prototype
    // method Nest binds the route to. The field would win and the route would be an object.
    @Inject(ABANDON_NOTICES) private readonly inbox: AbandonNoticePort,
  ) {}

  // One request of one person. It answers an answer, the existing pages, a question, a ramifications
  // report or a draft, and which of those it is belongs to `routeRequest` and not to this route.
  //
  // The body names no wiki, deliberately. Where a piece of text belongs is `placeOf`'s answer out of
  // the existing structure and the layer table (`UC-KNOW-2`), so a caller-chosen wiki would be the
  // caller picking the layer, which is the judgement the agent exists to make.
  @Access('authenticated')
  @Post('requests')
  @HttpCode(HttpStatus.OK)
  request(
    @Body() body: unknown,
    @Headers('authorization') authorization?: string,
  ): Promise<DocAgentOutcome> {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    const prompt = requiredText(body, 'prompt')
    const verdict = verdictOf(body)
    const supplied = optionalText(body, 'supplied')
    const acknowledgedReport = optionalText(body, 'acknowledgedReport')
    // THE OTHER THING A RUN CAN BE CONTINUED BY: the answer the person asked to have documented,
    // which is how the offer of an answered run is taken up (`UC-DOCAG-7`). Read exactly as
    // strictly as the acknowledgement above, because it is the same shape and the same sentence:
    // given and unusable is an error, absent is legal.
    //
    // WITHOUT IT THE ACCEPTANCE IS UNREACHABLE FROM THIS LANE, and that is measured rather than
    // argued. The service stopped inferring the acceptance from the shape of the call and now
    // requires it to be named, so a follow-up that continues a run and names neither the report nor
    // the answer is refused (`requireOneRequest`). This route dropped the field before the service
    // could read it, so the one body that IS an acceptance arrived as the one shape that is
    // refused. MEASURED against the running backend on port 3002: a question answered with an
    // `answerId`, and the acceptance naming that very id answered 409 in 11 ms.
    const acknowledgedAnswer = optionalText(body, 'acknowledgedAnswer')
    // The run this call continues, beside the thing it answers, and the two travel together for one
    // reason: the service compares what the call names against what THAT run holds. A body that
    // names a report but no run acknowledges a report nothing can look up, so the second call of
    // `UC-DOCAG-5` opens a fresh run, never reads the stored report back and answers with the
    // report again. The run id is in the BODY here and in the path on the two routes that address
    // one pending thing: this route also serves the first call, which names no run at all.
    //
    // The offer of an answered run is taken up the same way and by the same pair: the run id beside
    // `acknowledgedAnswer`, and the prompt is then the person saying yes. The run id ALONE is not
    // an acceptance and is refused, because every follow-up on an answered run names the run, and a
    // second question, a correction or a retry would otherwise silently redraft the old answer.
    const run = optionalText(body, 'run')
    // THE SAME FLAG THE FEEDBACK ROUTE TAKES, on the request that starts the work rather than only
    // on a round about its result. The row it reaches is "documented plus too-thin": that row reads
    // the code only where the pages record where the topic lives, which is no page of this
    // deployment, so a person who says a page is too thin had no way to ask for the missing part to
    // be looked up. They had to accept a draft rearranged out of the same page and then spend a
    // round of feedback asking for the code. Absent keeps the row deciding for itself.
    const needsCodeAnalysis = optionalBoolean(body, 'needsCodeAnalysis')
    // The project the request documents, which picks the wiki (`targetWikiOf`). Absent is the general wiki.
    const project = optionalText(body, 'project')
    return this.run(identity, DOC_AGENT_ACTIONS.request, undefined, true, () =>
      this.agent.request({
        // The page lane, from the authenticated HTTP identity and from no other source. This is one
        // of exactly two routes that may declare a caller at all.
        caller: callerOf(identity),
        prompt,
        project,
        verdict,
        supplied,
        acknowledgedReport,
        acknowledgedAnswer,
        run,
        needsCodeAnalysis,
      }),
    ).then(answeredOutcome)
  }

  // The answer to the question the agent asked, on the SAME run (`UC-DOCAG-3`'s second scenario).
  // The run id is in the path because the answer is addressed to one pending question and to no
  // other, and the service refuses a run that is not the caller's and a run with nothing pending.
  @Access('authenticated')
  @Post('requests/:run/answer')
  @HttpCode(HttpStatus.OK)
  answer(
    @Param('run') run: string,
    @Body() body: unknown,
    @Headers('authorization') authorization?: string,
  ): Promise<DocAgentOutcome> {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    // The guard `requiredId` was written for, on the route that takes a run id. See the comment on
    // that function: the three `:run` routes walked past it and only `feedback` called it, so a
    // whitespace run id reached the store and came back as "it ended, it expired", which describes a
    // run that once existed and sends the caller looking for a history there never was.
    const id = requiredId(run, 'run')
    const answer = requiredText(body, 'answer')
    // OPTIONAL HERE, and no longer the only way material survives the question. The run holds what
    // the first call supplied (`RunRecord.supplied`), so a front end that sends nothing loses
    // nothing; what this field is for is the person who has MORE material by the time they answer,
    // and their newer text wins over what the run holds.
    const supplied = optionalText(body, 'supplied')
    // Re-offered across the question, and now the one field that is: it is not material but a
    // request to spend an analysis on this round, the run record does not hold it, and the round it
    // asks about is the one this call is making.
    const needsCodeAnalysis = optionalBoolean(body, 'needsCodeAnalysis')
    return this.run(identity, DOC_AGENT_ACTIONS.answer, id, true, () =>
      this.agent.answerQuestion({
        run: id,
        actor: identity.username,
        answer,
        supplied,
        needsCodeAnalysis,
      }),
    ).then(answeredOutcome)
  }

  // One round of feedback on one draft (`UC-KNOW-11`, `UC-DOCAG-6`). The chain is in the BODY while
  // the draft id is in the path, because a draft is addressed as `(chain, id)`: two chains can hold
  // a byte-identical draft, and an id alone would spend one chain's round on the other's draft.
  @Access('authenticated')
  @Post('drafts/:id/feedback')
  @HttpCode(HttpStatus.OK)
  feedback(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('authorization') authorization?: string,
  ): Promise<DocAgentOutcome> {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    const draft = requiredId(id)
    const chain = requiredText(body, 'chain')
    const prompt = requiredText(body, 'prompt')
    // `UC-DOCAG-6`'s second scenario is about THIS lane: "When the user gives feedback that needs
    // new code analysis / Then the agent implements the feedback / And the agent analyzes the code
    // again". `readFeedback` reads anything but `true` as no analysis, so a route that never read
    // the flag made that branch unreachable from the only front end the scenario is about.
    const needsCodeAnalysis = optionalBoolean(body, 'needsCodeAnalysis')
    // WHAT THIS ROUND DOES TO THE DOCUMENTATION, and this route used to give no way to say it. The
    // direction decides the one asymmetry of `UC-DOCAG-4`: a removal is allowed with no model call
    // (`guideline-gate.ts`), an addition is judged. With no field here every round arrived as an
    // addition, so a person asking for a paragraph to be cut paid for a guideline call the code
    // itself says a removal does not owe, and the authoring prompt then told the model to ADD
    // beside their removal sentence (`change-set-prompt.ts`). MEASURED against the running
    // deployment. Absent still reads as `add` one layer down, which is `readFeedback`'s own strict
    // side: the short-circuit past the gate is the value a caller has to name.
    const direction = directionOf(body)
    return this.run(identity, DOC_AGENT_ACTIONS.feedback, `${chain}/${draft}`, true, () =>
      this.agent.feedback({
        caller: callerOf(identity),
        chain,
        id: draft,
        prompt,
        direction,
        needsCodeAnalysis,
      }),
    ).then(answeredOutcome)
  }

  // The second call of `UC-KNOW-10`. The first call returned a draft and wrote nothing; this one
  // authorizes that draft by its run, and the gate mints the single-use grant. `confirmedBy`
  // defaults to the caller, which is the collapsed reading the corpus gives the page lane: the
  // person who asked is the person who decides, and the chain was opened under the service actor
  // so the gate does not refuse them as its opener.
  //
  // That default is only honest because the service refuses a run that is not the caller's, the way
  // it does on answer and on cancel. It did not, and the two together handed a stranger holding a
  // run id the grant and an audit row naming them as the deciding person.
  //
  // **IT CAN ANSWER A DRAFT INSTEAD OF A GRANT**, and a front end that only reads `grant` will miss
  // it. Since the developer's ruling 3 the service brings the wiki into the chain before it mints
  // anything (`DocAgentService.broughtForward`), so a commit that landed while the draft was waiting
  // comes back as the `refreshed` outcome: the work re-applied on the wiki as it now stands, read by
  // the reviewer again, with a new id. That draft has to be READ and authorized by a second call;
  // the ruling is explicit that it never rides on an authorization given for the draft it replaces,
  // and the grant this call would have minted names the old id, which no longer exists as a draft
  // anybody can write. The alternative was the state this replaces: a grant minted here, a
  // `stale-base` refusal at the confirm next door, and a whole drafting session thrown away over a
  // commit that touched none of the drafted pages.
  @Access('authenticated')
  @Post('requests/:run/authorize')
  @HttpCode(HttpStatus.OK)
  authorize(
    @Param('run') run: string,
    @Body() body: unknown,
    @Headers('authorization') authorization?: string,
  ): Promise<Awaited<ReturnType<DocAgentService['authorize']>>> {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    // Before the body and before the service, like `answer` and `cancel`: a blank path segment is a
    // caller mistake with a 400 of its own, not a run that ended.
    const id = requiredId(run, 'run')
    const confirmedBy = optionalText(body, 'confirmedBy') ?? identity.username
    return this.run(identity, DOC_AGENT_ACTIONS.authorize, id, true, () =>
      this.agent.authorize({
        run: id,
        actor: identity.username,
        confirmedBy,
        // From the AUTHENTICATED identity, exactly as `kb-write.controller.ts` reads it on its own
        // authorize route. It is the gate's first question about a confirmation
        // (`judgeConfirmation`), and `write-gate.service.ts` states whose job it is to answer:
        // "an agent run that omits the flag is judged as a person, so the flag has to be SET by the
        // route". A hardcoded `false` here was that omission with a different spelling, and it
        // would have made every forced draft of an agent run self-confirmable on this one seam.
        //
        // Nothing in this repository sets `via` yet, so the value is `false` today either way. That
        // is the argument FOR reading it rather than against: a constant is right by accident until
        // the auth seam starts setting the field, and then it is silently wrong on the one route
        // where `UC-KNOW-12`'s forced class is decided. Compared against the literal `'agent'` and
        // never read as truthiness, for the neighbour's reason: a second member added to that union
        // has to be decided here rather than counted as an agent by accident.
        viaAgent: identity.via === 'agent',
      }),
    ).then(answeredOutcome)
  }

  // Ending a run before the sweep would. Idempotent, like the write path's own `dispose`: a caller
  // that cannot know whether it already ran must not be punished for asking twice.
  @Access('authenticated')
  @Delete('requests/:run')
  @HttpCode(HttpStatus.NO_CONTENT)
  cancel(@Param('run') run: string, @Headers('authorization') authorization?: string) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    // Idempotent is not the same as lenient: a blank segment names no run at all, so it is a 400
    // here rather than a 204 claiming something was ended.
    const id = requiredId(run, 'run')
    return this.run(identity, DOC_AGENT_ACTIONS.cancel, id, true, () =>
      this.agent.dispose({ run: id, actor: identity.username }),
    )
  }

  // THE SWEEP, TRIGGERED BY AN OPERATOR. `DocAgentService.sweep` is the seam a schedule will call
  // (`WP-40.7`), and until this route existed it had no caller in the production code at all: the
  // service's own comment named two ways a run ends, "when someone cancels it or when an operator
  // triggers a sweep", and only the first one was reachable. So `DOC_AGENT_RUN_TTL_MS` was parsed
  // into an option nothing consulted, no run ever expired, the chain and the fetch-only clone of
  // every abandoned run stayed on this host forever, and `GET /docs-agent/notices` below could only
  // ever answer `[]`, because the sweep is the only thing in this package that writes a notice.
  //
  // **ADMIN ONLY, and it is the one route here a role decides.** Every other write of this
  // controller is bounded to the caller's own run: `answer`, `authorize` and `cancel` go through
  // `requireRequester`, and `feedback` reaches a draft only through the run that holds it, so the
  // worst a caller can do is end their own work. The sweep is the opposite of that by construction.
  // It takes no run id, so there is nothing a requester check could bound; it ends OTHER people's
  // runs, disposes chains opened under the service actor, deletes the workspaces behind them and
  // writes a notice into the inbox of whoever asked. Open to any authenticated caller it would be a
  // one-call way to end a colleague's pending draft, and the notice would tell them the agent had
  // given up on it. `ADMIN_ROLE` is what this app already spends on process-wide operator work
  // (`coverage.controller.ts` and `eval.controller.ts` gate their own refresh and run on it), so
  // this is the same gate rather than a fourth answer to who an operator is.
  //
  // The refusal is RECORDED before it is thrown, the way `users.controller.ts` records its own:
  // somebody holding a valid token and calling an admin-only write is exactly what a compliance
  // reviewer is looking for, and it is invisible in a log that only keeps what succeeded. The
  // envelope cannot do it, because the role is decided before there is anything to run.
  //
  // It takes NO instant and no TTL from the caller. Both are the deployment's (`DocAgentOptions`),
  // and a caller-chosen now or ttl would let one call end every run that exists.
  @Access('service-checked', 'admin check with an audited denial (denyWrite) in the handler')
  @Post('sweep')
  @HttpCode(HttpStatus.OK)
  sweep(@Headers('authorization') authorization?: string) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    if (identity.role !== ADMIN_ROLE) {
      this.governance.denyWrite({ actor: identity.username, action: DOC_AGENT_ACTIONS.sweep })
      throw new ForbiddenException(
        'A sweep ends the runs of everyone on this instance, so it is restricted to the Admin ' +
          'role. Your own run ends with DELETE /docs-agent/requests/:run.',
      )
    }
    // No target: the sweep names no single run, and the outcome it answers lists the ones it ended.
    return this.run(identity, DOC_AGENT_ACTIONS.sweep, undefined, true, () => this.agent.sweep())
  }

  // The abandon inbox of `UC-KNOW-10`'s third scenario: "the harness reports the end of the draft to
  // a person". An audit row is a record and not a report, so the sweep writes a notice and this
  // route is where the person collects it. `WP-39.10` renders it.
  //
  // WHAT FILLS IT is the route above and nothing else, which is why the two arrived together. This
  // comment used to call the inbox retrievable while no code path in the process wrote a notice, so
  // the route was reachable and structurally empty.
  //
  // It takes NO username. The name is the authenticated caller's, because a notice names the wiki,
  // the page and the request that ended, and a `?username=` parameter would hand any authenticated
  // caller somebody else's abandoned work.
  @Get('notices')
  notices(@Headers('authorization') authorization?: string) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    return this.run(identity, DOC_AGENT_ACTIONS.notices, identity.username, false, () =>
      this.inbox.inboxOf(identity.username),
    )
  }

  // The envelope, once, for all six routes: the allow-list check for the five writes, the call, one
  // audit row, and the mapping of the errors that mean "there is nothing here to decide about".
  //
  // **The mapping runs OUTSIDE `govern` and that is load-bearing**, though it reads like a bracket
  // moved. `govern` builds the `outcome: 'error'` row out of the thrown value
  // (`sanitizeErrorDetail`: its message and its class), so with the mapping inside, the row recorded
  // whatever the HTTP exception carried. Since `asHttpError` now answers ONE constant sentence for
  // the whole 404 family, a row written from the mapped error would say "nothing addressable" for a
  // foreign run, an unknown run and an ended one alike, and the one place entitled to know which of
  // the three it was would be the one place that no longer did. Out here the audit sees
  // `ForeignRunError` with its own sentence and the caller sees the constant; the cause is carried
  // on the exception as well, for whatever reads it after this.
  private async run<T>(
    identity: Identity,
    action: string,
    target: string | undefined,
    write: boolean,
    fn: () => Promise<T>,
  ): Promise<T> {
    try {
      return await this.governance.govern({ identity, action, target, write }, fn)
    } catch (err) {
      throw asHttpError(err)
    }
  }
}

// The one place this transport says which caller it is. `kind` is a literal here and never a field
// of the body, and the username is the authenticated one.
function callerOf(identity: Identity): DocAgentCaller {
  return { kind: 'page', username: identity.username }
}

/**
 * The status code of one outcome, as the paragraph at the head of this file argues it.
 *
 * ONE FUNCTION FOR THE FOUR ROUTES THAT ANSWER AN OUTCOME, because a status vocabulary spelled once
 * per route is a vocabulary that disagrees with itself the first time a member is added. `sweep`
 * answers a report rather than an outcome and does not come through here, and `cancel` answers
 * nothing at all.
 *
 * The outcome travels as the body of both exceptions, so nothing a caller could read off the 200
 * answer is lost by the status line. Nest renders an object passed to an `HttpException` as the
 * response body verbatim, which is the whole reason the object goes in rather than its `detail`.
 */
function answeredOutcome<T extends { kind: string }>(outcome: T): T {
  if (outcome.kind === 'unavailable') throw new ServiceUnavailableException(outcome)
  if (outcome.kind === 'model-gave-up') throw new BadGatewayException(outcome)
  return outcome
}

// THE ONE BODY THE WHOLE 404 FAMILY ANSWERS WITH, and the reason it is a constant rather than each
// error's own sentence. The status code was already shared: a chain, a draft or a run this process
// does not hold and one another party holds all answer 404, because a 403 tells a stranger holding
// an id that the thing is real and that there is somebody else to go looking for. The MESSAGES gave
// that back. MEASURED in the second live run: a foreign run answered "A run belongs to the party
// that asked for it, and this call is not from that party", an unknown one answered "No run ... is
// held here. It ended, it expired ...", and after the owner deleted the run the very same id flipped
// from the first sentence to the second for the same caller. So one caller could tell a live run of
// somebody else from an id nothing holds, and could watch a run's existence change, which is exactly
// the oracle the 404 was chosen to close.
//
// It is still meant to be USABLE, which is why it is a paragraph and not "not found": the legitimate
// caller's way on is the same in every case this covers, so naming it costs nothing and saves them a
// guess. What it must never do is say WHICH of the cases it is, and the distinguishing sentences are
// not lost: `run` above records the raw error, with its class, into the audit row, and the exception
// carries it as its `cause`.
const NOT_ADDRESSABLE =
  'Nothing here can be addressed under the ids this call named. They were never held by this ' +
  'process, they have ended or expired, or they are held for another party: this refusal does not ' +
  'say which, on purpose, because an id is a handle and not a permission. The way on is the same ' +
  'in all of those cases: open a new request with POST /api/docs-agent/requests and work from the ' +
  'ids it answers with.'

// 404 for a chain, a draft or a RUN the store does not hold and for one another party opened, 410
// for a chain whose workspace this process no longer holds. Everything else is rethrown as itself;
// in particular no refusal of the agent travels this way, because a refusal is an outcome.
//
// The run belongs in that list and used to be missing from it, which is the four routes that take a
// `:run` answering 500 for the two ordinary things that happen to a run: it expires, or the id in
// the caller's hand was never theirs. A 500 says this server broke; both of those are the caller
// holding a handle that no longer addresses anything, which is what a 404 says. `ForeignRunError`
// joins `ForeignChainError` on the same 404 for the same reason. `NoDraftYetError` joins them for
// the one fact it still carries, a `(chain, id)` no live run here holds: MEASURED against the
// running backend, a second round of feedback on a draft whose run had ended answered 500 with "No
// run here holds that draft", and a 500 says the server broke. 404 rather than 410, for the same
// reason a foreign chain is a 404: a chain served by another instance was never here, and 410 would
// claim it was and is gone.
//
// **The six share one body and no longer their own sentences** (`NOT_ADDRESSABLE`). A test that
// asserts two of these bodies are byte-identical is what keeps that closed, because the status code
// cannot see the regression: this whole family already agreed on 404 while the messages told the
// cases apart.
//
// `UnrelatedRunError` is the second 409 and it is about the BODY rather than about a state: the run
// is here and is the caller's own, and the call carries both the run's request and a prompt of its
// own with nothing to say which of them is the request. It is refused rather than read as either,
// because reading it as both is what produced a page about a topic the person never asked about
// (`requireOneRequest`). A 400 would fit the body half of it; 409 is the closer sentence, since the
// same body with a report id on it, or without the run id, is a request this route answers. It is
// also the answer a run id in the body gets when nothing holds that run, for the reason the header
// gives: on that route the two cannot be told apart without naming the party.
//
// `NoPendingQuestionError` and `NoDraftOnRunError` are the members that are NOT a 404, because they
// fail the very test the six share. The six say this process cannot address what the caller named;
// these two say the run is here, it is the caller's own, and it is simply not in the state the call
// assumes, so a 404 would deny a run the next call can still use. MEASURED, once for each: an answer
// sent twice answered 500 "Internal server error" in 15 ms, and `authorize` on a live own run with
// no draft answered 404 four milliseconds before a 409 on the same run proved it was addressable.
// Nothing is leaked by separating them from the 404, and it is the same argument twice:
// `answerQuestion` and `authorize` both ask `requireRequester` before they look at the state, so
// only the party that asked for the run reaches this code at all.
function asHttpError(err: unknown): unknown {
  if (
    err instanceof UnknownChainError ||
    err instanceof UnknownDraftError ||
    err instanceof ForeignChainError ||
    err instanceof UnknownRunError ||
    err instanceof ForeignRunError ||
    err instanceof NoDraftYetError
  ) {
    // The cause travels, the sentence does not: an exception filter or a stack dump on this host may
    // read which of the six it was, and the response body may not.
    return new NotFoundException(NOT_ADDRESSABLE, { cause: err })
  }
  if (
    err instanceof NoPendingQuestionError ||
    err instanceof UnrelatedRunError ||
    err instanceof UnknownProjectWikiError ||
    err instanceof NoDraftOnRunError
  ) {
    return new ConflictException(err.message)
  }
  return err instanceof WorkspaceGoneError ? new GoneException(err.message) : err
}

// A required string field of a body this code does not control. The message names the FIELD and
// never the value: the prompt goes through here, and a message quoting it would put the user's text
// into an HTTP response and a log at once.
function requiredText(body: unknown, field: string): string {
  const value = fieldOf(body, field)
  if (typeof value !== 'string' || value.trim() === '') {
    throw new BadRequestException(`"${field}" is required and must be a non-empty string.`)
  }
  return value
}

// Absence is legal, and "given yet unusable" is an error, the same reading as `optionalStr` in
// `docs-agent-toolset.ts`, which is the point of the shape rather than a coincidence. It used to
// answer `undefined` for a wrong-typed value, so one bad body was a loud refusal on the MCP lane and
// a silent default here: a caller who sent a number as `supplied` was told nothing and got a draft
// authored as though they had supplied nothing at all. Two contracts for one service, and the
// direction that refuses is the one both lanes now take.
//
// The empty string stays absent on both lanes, which is not the same laxness: `''` supplies no
// information, names no report and names no run, so the code behind every one of these fields reads
// it as the omitted property already.
function optionalText(body: unknown, field: string): string | undefined {
  const value = fieldOf(body, field)
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') {
    throw new BadRequestException(`"${field}" must be a string when it is given.`)
  }
  return value
}

// The same rule for the one flag this controller takes. NOT coerced with `=== true`, which is how
// `readFeedback` reads it one layer down: down there the value has already been validated and
// anything but `true` honestly means "no analysis", while up here a caller who sent the string
// 'yes' made a mistake that has an answer, and silently giving them the branch of `UC-DOCAG-6` they
// did not ask for is not it.
function optionalBoolean(body: unknown, field: string): boolean | undefined {
  const value = fieldOf(body, field)
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') {
    throw new BadRequestException(`"${field}" must be a boolean when it is given.`)
  }
  return value
}

// An unknown verdict is a 400 and NOT silently read as "no verdict". The tie-break of `UC-DOCAG-9`
// sends a request with no verdict back to the user with the existing text, so swallowing a
// misspelled `too-long` would answer a removal request by restating the page the user just called
// too detailed.
function verdictOf(body: unknown): DocVerdict | undefined {
  const value = fieldOf(body, 'verdict')
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || !(DOC_VERDICTS as readonly string[]).includes(value)) {
    throw new BadRequestException(`"verdict" must be one of ${DOC_VERDICTS.join(' | ')}.`)
  }
  return value as DocVerdict
}

// The same rule as `verdictOf` for the direction of one round of feedback, and it refuses for the
// same reason. `readFeedback` reads anything but `remove` as `add`, which is the honest strict side
// one layer down where the value has already been validated; up here a caller who typed `delete` or
// `removal` made a mistake that has an answer, and silently judging their removal as an addition is
// not it. Absence is legal and stays the default of `readFeedback`.
function directionOf(body: unknown): FeedbackDirection | undefined {
  const value = fieldOf(body, 'direction')
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || !(FEEDBACK_DIRECTIONS as readonly string[]).includes(value)) {
    throw new BadRequestException(`"direction" must be one of ${FEEDBACK_DIRECTIONS.join(' | ')}.`)
  }
  return value as FeedbackDirection
}

// A path segment the router filled in. The router cannot match an empty segment, so this guards the
// case the router is not involved in: a direct caller, and a segment that is whitespace.
//
// **All four routes that take a path segment call it now**, and until the second live run only
// `feedback` did. MEASURED: `POST /docs-agent/drafts/%20/feedback` answered 400 while
// `POST /docs-agent/requests/%20/answer` and `.../authorize` answered 404 "No run " " is held here.
// It ended, it expired", which is a sentence about a run that once existed, for an id that was never
// one. The paragraph above claimed the guard covered exactly that case while it covered a quarter of
// it. `kb-write.controller.ts` calls its own on both of its segments, which is why the write path
// answered 400 for the same input.
//
// The field is named so the message says which segment: `"run"` on the three run routes and `"id"`
// on the draft route, the way the write controller already names `"chain"` beside its `"id"`.
function requiredId(value: string, field = 'id'): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new BadRequestException(`"${field}" is required and must be a non-empty string.`)
  }
  return value
}

// `unknown` rather than a declared interface: declaring a body as a type does not make it be that
// type, and a truthy-but-wrong-typed field has to be refused exactly like an absent one.
function fieldOf(body: unknown, field: string): unknown {
  return typeof body === 'object' && body !== null
    ? (body as Record<string, unknown>)[field]
    : undefined
}
