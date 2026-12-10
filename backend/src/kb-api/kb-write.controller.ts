import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  GoneException,
  Headers,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
  ServiceUnavailableException,
} from '@nestjs/common'
import { HumanOnly } from '../core/governance/human-approval.guard'
import { AuthService } from '../core/governance/auth.service'
import { GovernanceService } from '../core/governance/governance.service'
import type { Identity } from '../core/governance/identity'
import { MalformedPatchError } from '../core/kb/write/diff'
import { DraftMaterialError, EmptyDraftError } from '../core/kb/write/draft'
import { UnknownChainError } from '../core/kb/write/draft-store'
import { WorkspaceUnavailable } from '../core/kb/write/workspace.port'
import { renderRefusal } from '../core/kb/write/write-gate'
import {
  ForeignChainError,
  UnknownDraftError,
  WorkspaceGoneError,
  WriteGateService,
  type RefreshOutcome,
} from '../core/kb/write/write-gate.service'
import type { DraftOutcome, FeedbackOutcome, WriteRefusal } from '../core/kb/write/write-shapes'
import { Access } from '../core/governance/access.decorator'

// The HTTP surface of the write path (`WP-39.6`, D9): the draft chain of `UC-KNOW-10`, the forced
// confirmation of `UC-KNOW-12` and the one-write grant of `UC-KNOW-9`, as seven routes over
// `WriteGateService`.
//
// **Recorded deviation from the plan**, which put these routes on `kb.controller.ts` (section 5.2).
// They live in a controller of their own for three reasons, none of them tidiness: the read
// controller already takes nine collaborators and would take the write path's on top of them; the
// event receiver of D7 is already a separate controller (`kb-events.controller.ts`) with its own
// posture, so a single file would not have been the whole HTTP surface anyway; and the read side is
// audited as reads while every route here is a bounded WRITE, which is a different envelope call and
// a different allow-list entry. What is NOT split is the decision: every route here delegates to the
// one `WriteGateService`, so there is still exactly one gate.
//
// Three rules hold for all seven routes, and each one is a rule about failing CLOSED:
//
//   1. **Authentication is at the front, synchronously.** The bearer resolves to the authoritative
//      principal before the body is looked at, before the envelope, and before the gate is reached,
//      the way `kb.controller.ts:46-49` does it. The authenticated caller is also the only source of
//      an actor, and every route that has one passes `identity.username`: `openChain` records who
//      opened the chain, `draft`, `feedback` and `dispose` are refused unless the caller IS that
//      party, `authorize` and `confirm` are refused unless the chain was opened FOR the caller, and
//      `judgeConfirmation` weighs a confirmation against the caller as well as against the opener
//      (all four in `write-gate.service.ts`). An actor taken from the body would let a caller
//      nominate whoever it liked as the chain's opener, as the confirmer of its own forced draft, as
//      the person a draft was made for, or as the party whose workspace it is drafting in.
//   2. **Every route runs inside `GovernanceService.govern` with `write: true`** and its own action
//      from `KB_WRITE_ACTIONS`. That is what consults the bounded-write allow-list, which
//      `KbApiModule` extends; a route whose action is not registered is refused by the envelope
//      (the `opts.write` branch of `GovernanceService.govern`) rather than silently permitted.
//   3. **The body is validated here, by hand.** This app installs no global validation pipe, so
//      nothing else would: a missing or wrong-typed `wiki`, `chain`, `grant` or draft id is a 400
//      that never reaches the service.
//
// **A refusal is a 200 carrying the union, not an HTTP error status.** The discriminated unions of
// `write-shapes.ts` are the contract the two later packages build against (plan section 5.2:
// `WP-40.5`'s documentation agent and `WP-40.6`'s doc-review agent), and mapping the eight refusal
// kinds onto status codes would invent a second vocabulary for the same thing, which every caller
// would then have to read twice and keep in step. The refusal travels with the message from
// `renderRefusal`, which is the one rendering of a refusal in this package (`write-gate.ts`'s
// `renderRefusal`), so a caller need not build a sentence out of the union itself. The CAPPED
// outcome of the two drafting routes carries that same sentence (`withCapMessage`): it is not a
// `WriteRefusal`, but it is the exit that ends a request, and it was the only one whose reader had
// to write the sentence themselves.
//
// **That 200 has to be written down, because `@Post` answers 201 on its own.** THE HOLE THIS
// CLOSES: without an `@HttpCode`, Nest answered 201 Created for a `no-grant`, for a
// `needs-human-confirmation` and for a capped chain, so this file's own contract paragraph said one
// thing while every refusal on the wire said another, and anything counting creations counted the
// gate's refusals among them. Five routes therefore carry `@HttpCode(HttpStatus.OK)`, the way the
// sibling receiver carries `@HttpCode(HttpStatus.ACCEPTED)` (`kb-events.controller.ts`).
//
// `POST chains` is the deliberate exception and KEEPS the 201: it really does create something, a
// chain and the workspace directory the answer then names, which is exactly what a 201 claims.
// `DELETE chains/:chain` needs no decorator either, because `@Delete` already defaults to 200 and
// this route answers a body a 204 would forbid.
//
// The exceptions in the other direction, and there are only five: 401 for authentication, 400 for a
// body whose own arguments do not hold together, 400 as well for a workspace holding material that
// is not a draft, 404/410 for a chain or draft this process cannot address at all, and 503 for a
// deployment that has no workspace configured. Those are not gate verdicts; they say the request
// named nothing to decide about, or that this server cannot decide at all.
//
// **Who may address a chain, since the routes take a chain id from the body.** Three of them are
// the opener's alone: `draft`, `feedback` and `dispose` pass the authenticated caller into the
// service, which refuses a caller that is not the party that opened the chain
// (`write-gate.service.ts`'s `ForeignChainError`) and answers 404 here, so a chain id that leaks is
// not a licence to draft in, revise or delete somebody else's work.
//
// `authorize` and `confirm` are the REQUESTER's, which since 2026-09-18 is a narrower thing than
// "any authenticated caller" and still not the opener. They are not bound to the opener, because
// the deciding person of `UC-KNOW-29` is not the opener and that binding would make the two-party
// rule impossible to satisfy. They are bound to the party a chain was opened FOR when it records
// one (`write-gate.service.ts`'s `requireRequester`), which is another 404 here and for the same
// reason as above. THE HOLE THAT CLOSES, measured against the running deployment on 2026-09-17: a
// chain the documentation agent opens for a person is opened under a constant service actor, so
// "not the opener" was satisfied by every other human, and a second person walked out of this route
// with a valid single-use grant for a draft they had not asked for. A chain this route opens
// records no requester, because `openChain` below sends none: the caller opens it for itself, and
// those chains keep the two-party rule they always had. What holds both routes on top of that is
// still what they decide about, a confirmation the caller itself gave and a grant that names one
// draft.
//
// `refresh` is the seventh and is BOTH of them: the opener or the requester, and nobody else
// (`write-gate.service.ts`'s `requireChainParty`). It moves the tree every later draft of the chain
// comes from, so it cannot be as open as `authorize` once was; and it is the way out of the
// `stale-base` refusal, which is held by the person the chain was opened for, so it cannot be as
// narrow as `draft` either.
//
// **What this controller still does not carry, stated because it is a real limit rather than an
// oversight.** Nothing here binds a chain to a wiki-side permission or to a session: an
// authenticated caller may open as many chains as it likes, and the audit row every call leaves
// under the caller's own name is what makes that reviewable rather than prevented. `WP-40.5` owns
// the chain's lifecycle and is where a quota or an expiry would belong.

// The bounded-write action per route, in one place, because two places would let a route audit under
// a name the module never registered, and such a route is refused by the envelope forever. The
// module registers exactly these values (`kb.module.ts`).
export const KB_WRITE_ACTIONS = {
  chain: 'kb.write.chain',
  draft: 'kb.write.draft',
  feedback: 'kb.write.feedback',
  authorize: 'kb.write.authorize',
  confirm: 'kb.write.confirm',
  // The way forward from a `stale-base` refusal (`write-gate.ts`'s message and ruling 3 of the
  // doc-agent campaign). A WRITE and not a read: it fetches the wiki into the chain's clone,
  // re-applies the work on top of it and produces a draft, so it changes what every later call of
  // this chain decides about, even though nothing of it reaches the wiki.
  refresh: 'kb.write.refresh',
  // Not `kb.write.delete`: `registerWrite` refuses a destructive action name outright
  // (`GovernanceService.registerWrite`, against the `DESTRUCTIVE_VERBS` word list), and this is not
  // a delete anyway. It ends the life of a
  // workspace nobody authorized (`UC-KNOW-10`), and the wiki is untouched by it.
  dispose: 'kb.write.dispose',
} as const

// THE ONE BODY THE WHOLE 404 FAMILY ANSWERS WITH. `asHttpError` below says what it closes and what
// was measured; this is the sentence itself, in one place because the property that matters is that
// the four cases are BYTE-IDENTICAL from outside, and two spellings of it would be the leak back.
//
// It stays usable, which is why it is a paragraph rather than "not found": the way on is the same in
// every case it covers, so naming it costs the legitimate caller nothing and saves them a guess.
// What it must never do is say which of the cases it is.
const NOT_ADDRESSABLE =
  'Nothing here can be addressed under the chain and draft this call named. They were never opened ' +
  'by this process, they have ended, or they are held for another party: this refusal does not say ' +
  'which, on purpose, because a chain id is a handle and not a permission. The way on is the same ' +
  'in all of those cases: open a chain of your own with POST /api/kb/write/chains and draft in that ' +
  'one.'

@Controller('kb/write')
export class KbWriteController {
  constructor(
    private readonly auth: AuthService,
    private readonly governance: GovernanceService,
    private readonly gate: WriteGateService,
  ) {}

  // Opens a chain and the workspace it works in, and answers the three things a draft is made of
  // under plan 5.1: the chain, the directory the agent may change what it needs in, and the commit
  // the diff will be taken against. The root is handed out because the clone under it is fetch-only
  // and holds no credential (plan 5.1 point 1), which is what makes it safe to name at all.
  //
  // The one route here that keeps the 201 of a bare `@Post`, and it keeps it on purpose: a chain
  // and its workspace directory come into existence in this call, and the answer names them.
  @Access('authenticated')
  @Post('chains')
  openChain(@Body() body: unknown, @Headers('authorization') authorization?: string) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    const wiki = requiredText(body, 'wiki')
    const userPrompt = optionalPrompt(body)
    const imports = optionalImports(body)
    return this.write(identity, KB_WRITE_ACTIONS.chain, wiki, () =>
      this.gate.openChain({
        wiki,
        actor: identity.username,
        // Spread, so a request with no prompt calls a gate with no key. The store refuses a blank
        // one anyway; this is what keeps a body-less call from recording a field it never sent.
        ...(userPrompt === undefined ? {} : { userPrompt }),
        ...(imports === undefined ? {} : { imports }),
      }),
    )
  }

  // The next draft of the chain: the workspace's tree as it stands, diffed against the base. Called
  // again after each round of feedback, which is why one workspace produces successive drafts.
  //
  // **It answers a `DraftOutcome` and not a `Draft`**, so a capped chain answers `capped` here just
  // as it does on the feedback route. The hole that closes: the round budget of `UC-KNOW-30` used to
  // be spent by `feedback` alone, so a caller could revise a chain without limit by asking this
  // route for the next draft instead, and the cap belonged to whichever route the caller picked
  // rather than to the harness ("The harness holds the draft and counts the rounds, so the cap
  // belongs to the harness and not to the agent",
  // know-knowledge-and-context-architecture.md:857-858).
  //
  // Both kinds are a 200, which is the rule this controller already states for a refusal: the union
  // is the contract the two later packages build against, and a capped chain is an outcome its
  // caller renders rather than an HTTP error. The union travels whole, and the capped kind gains
  // the rendered sentence next to it (`withCapMessage`), exactly like the feedback route's.
  @Post('drafts')
  // 200 and not the 201 a bare `@Post` answers: a capped chain produced no draft at all, and a
  // creation is precisely what this route may not claim in that case.
  @Access('authenticated')
  @HttpCode(HttpStatus.OK)
  draft(@Body() body: unknown, @Headers('authorization') authorization?: string) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    const chain = requiredText(body, 'chain')
    return this.write(identity, KB_WRITE_ACTIONS.draft, chain, async () =>
      withCapMessage(await this.gate.draft({ chain, actor: identity.username })),
    )
  }

  // One round of feedback on one draft. The chain is in the BODY while the draft id is in the path,
  // because a draft is addressed as `(chain, id)`: two chains can legitimately hold a byte-identical
  // draft, and an id alone would let a round spent in one chain land on the other's draft
  // (`write-shapes.ts`'s `Draft`).
  @Post('drafts/:id/feedback')
  // 200: one round of feedback revises a draft or is refused by the cap, and neither outcome
  // creates a resource the caller could go and address.
  @Access('authenticated')
  @HttpCode(HttpStatus.OK)
  feedback(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('authorization') authorization?: string,
  ) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    const draft = requiredId(id)
    const chain = requiredText(body, 'chain')
    return this.write(identity, KB_WRITE_ACTIONS.feedback, target(chain, draft), async () =>
      withCapMessage(await this.gate.feedback({ chain, id: draft, actor: identity.username })),
    )
  }

  // Runs the gate and, when it passes, mints the grant for that one write.
  //
  // `confirmedBy` is passed through UNTOUCHED and is never defaulted to the caller. That default is
  // the hole this route exists to not have: the service counts a confirmation only when the caller
  // itself gave it AND is not the party that opened the chain, which is the two parties of
  // `UC-KNOW-29` over the workbench interface (know-knowledge-and-context-architecture.md:833-835),
  // so a route defaulting it to its caller would hand every caller its own confirmation and make
  // every forced class of `UC-KNOW-12` decorative. A value that is not a string becomes absent
  // rather than a 400, which is the same closed direction: absent is no confirmation.
  //
  // The caller travels separately as the actor, and the two fields are not interchangeable: this is
  // the route where the deciding person is the one calling, so `identity.username` is what makes
  // `confirmedBy` more than a claim, while `confirmedBy` is what says a confirmation was given at
  // all.
  //
  // **And `via` travels with them**, which is the third fact this route owes the gate. It is set when
  // a principal acts THROUGH an agent run (`core/governance/identity.ts`), and dropping it here made
  // the forced confirmation of `UC-KNOW-29` satisfiable by any second AUTHENTICATED principal, an
  // agent run under a person's identity included: "That person reads the draft ... and the
  // confirmation grants the write" (know-knowledge-and-context-architecture.md:831-835), and a run
  // is not a person reading. Nothing sets `via` in this repository yet, so this was latent rather
  // than reachable, and it is one field before the first commit.
  //
  // The route passes the fact and does NOT refuse the call, unlike the four seams that answer an
  // agent principal with a 403 (`harness/config-model/harness-config.controller.ts`,
  // `terminal/terminal.service.ts`, `terminal/terminal.gateway.ts`,
  // `harness/debug-terminal/debug-terminal.service.ts`). Here the agent is the ordinary caller: it
  // authorizes the free drafts of `UC-KNOW-12` legitimately ("An addition to L5 stays the call of
  // the caller"), so a 403 would refuse the path the documentation agent is built to walk. What the
  // gate then answers for a FORCED draft is the refusal that already exists for exactly this
  // situation, `needs-human-confirmation`, as a 200 carrying the union like every other refusal
  // here.
  @Post('drafts/:id/authorize')
  // 200, and this is the route where a 201 was most misleading: the grant is a capability handed to
  // the caller for one write and never a resource on this server, and the other half of the union
  // is `needs-human-confirmation`, the gate declining to authorize anything at all.
  @Access('authenticated')
  @HttpCode(HttpStatus.OK)
  authorize(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('authorization') authorization?: string,
  ) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    const draft = requiredId(id)
    const chain = requiredText(body, 'chain')
    const confirmedBy = optionalText(body, 'confirmedBy')
    return this.write(identity, KB_WRITE_ACTIONS.authorize, target(chain, draft), async () => {
      const outcome = await this.gate.authorize({
        chain,
        id: draft,
        actor: identity.username,
        confirmedBy,
        // Compared against the literal `'agent'`, which is the only value the field has, rather than
        // read as truthiness: a principal is acting through a run or it is not, and a second value
        // added to that union has to be decided here rather than counted as an agent by accident.
        viaAgent: identity.via === 'agent',
      })
      return outcome.kind === 'refused' ? refusalBody(outcome.refusal) : outcome
    })
  }

  // Hands the authorized draft and its grant to the writer. The grant is verified INSIDE the
  // writer, so a call that reaches it without one fails there and not only here
  // (`write-shapes.ts`'s `WikiWriteRequest.grant`), and this route therefore checks only that a
  // grant was sent at all.
  @Post('drafts/:id/confirm')
  // 200 even for the written outcome, which is the one case worth arguing. What a successful
  // confirm creates is a COMMIT IN THE WIKI, on a server that is not this one and at a URL this
  // route does not answer for, so the 201 of "here is the resource you just made" would name
  // nothing addressable here. And the other half of the union is a refusal.
  @Access('authenticated')
  @HttpCode(HttpStatus.OK)
  @HumanOnly('kb.write.confirm')
  confirm(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('authorization') authorization?: string,
  ) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    const draft = requiredId(id)
    const chain = requiredText(body, 'chain')
    const grant = requiredText(body, 'grant')
    return this.write(identity, KB_WRITE_ACTIONS.confirm, target(chain, draft), async () => {
      const outcome = await this.gate.confirm({ chain, id: draft, actor: identity.username, grant })
      return outcome.kind === 'refused' ? refusalBody(outcome.refusal) : outcome
    })
  }

  // Brings the wiki as it now stands into the chain's workspace and hands back the draft that comes
  // out of it. **This is the route the `stale-base` refusal names**, and until it existed that
  // refusal named nothing: `WriteGateService.refresh` was built for ruling 3 of the doc-agent
  // campaign on 2026-09-17, the refusal was rewritten the same day to send its reader here, and no
  // HTTP route, no action on the allow-list and no caller anywhere reached it. A person holding that
  // refusal was told to do something nobody could do, which is worse than the sentence it replaced
  // ("dispose this chain and open a new one"), because that one at least described a real way out.
  //
  // The chain is in the PATH like `DELETE chains/:chain`, and for the same reason: this call is
  // about the chain itself rather than about a draft in it. No body at all, deliberately. A refresh
  // takes nothing from the caller: which commit it moves to is the wiki's answer, and a caller-named
  // head would be the caller choosing what the draft is diffed against.
  //
  // 200 and not 201: the common answer is `current`, which creates nothing, and the answer that does
  // produce a draft produces it inside a chain that already exists. The union travels whole, exactly
  // as the refusals next door do, and the capped exit gains the same rendered sentence they gain
  // (`withCapMessage`).
  //
  // **Who may call it is the gate's decision and it is narrower than this controller's other
  // routes** (`write-gate.service.ts`'s `requireChainParty`): the party that opened the chain, or
  // the party it was opened for. A chain another party holds is a 404 here like everywhere else on
  // this controller. It is not open to any authenticated caller the way `authorize` was before the
  // 2026-09-18 ruling, because a refresh moves the tree every later draft of the chain is taken
  // from; and it is not the opener's alone, because a chain the documentation agent opened is opened
  // under a service actor and the person who asked for the draft would then have no way out of the
  // very refusal this route answers.
  @Access('authenticated')
  @Post('chains/:chain/refresh')
  @HttpCode(HttpStatus.OK)
  refresh(@Param('chain') chain: string, @Headers('authorization') authorization?: string) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    const id = requiredId(chain, 'chain')
    return this.write(identity, KB_WRITE_ACTIONS.refresh, id, async () =>
      withCapMessage(await this.gate.refresh({ chain: id, actor: identity.username })),
    )
  }

  // Ends the life of a chain's workspace (`UC-KNOW-10`; `WP-40.5` decides when).
  //
  // It answers the same thing for a chain that was already disposed and for one nobody opened,
  // because the service is idempotent by design and a 404 here would need a store read whose only
  // purpose is to make an idempotent call stop being one. The audit row records who asked, which is
  // the fact worth keeping.
  //
  // A chain another party opened is the one case that does not answer `disposed`: it is a 404, so
  // an id that leaks cannot be used to delete the tree somebody else is drafting from.
  @Access('authenticated')
  @Delete('chains/:chain')
  dispose(@Param('chain') chain: string, @Headers('authorization') authorization?: string) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    const id = requiredId(chain, 'chain')
    return this.write(identity, KB_WRITE_ACTIONS.dispose, id, async () => {
      await this.gate.dispose({ chain: id, actor: identity.username })
      return { disposed: true as const }
    })
  }

  // The envelope, once, for all seven routes: the bounded-write check, the call, one audit row, and
  // the mapping of the three errors that mean "there is nothing here to decide about".
  //
  // The audit row this appends and the one `WriteGateService` appends are deliberately two rows and
  // not a duplicate: this one answers "was this HTTP caller allowed to make this call", the other
  // answers "what did the gate decide about this draft", and neither can be derived from the other
  // (`write-gate.service.ts`'s `record`).
  //
  // **The mapping runs OUTSIDE `govern`**, which reads like a bracket moved and is not. `govern`
  // builds the `outcome: 'error'` row out of the thrown value (`sanitizeErrorDetail`: its message
  // and its class), so with the mapping inside, the row recorded whatever the HTTP exception
  // carried. Since `asHttpError` now answers ONE constant sentence for the whole 404 family, a row
  // written from the mapped error would say "nothing addressable" for a foreign chain, an unknown
  // one and a foreign requester alike, and the audit, which is the one reader entitled to the
  // difference, would be the one reader that lost it. Out here it sees `ForeignChainError` with the
  // sentence the service wrote, and the caller sees the constant.
  private async write<T>(
    identity: Identity,
    action: string,
    target: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    try {
      return await this.governance.govern({ identity, action, target, write: true }, fn)
    } catch (err) {
      throw KbWriteController.asHttpError(err)
    }
  }

  // 404 for a chain or draft the store does not hold, 410 for a chain whose workspace this process
  // no longer holds, 400 for a workspace holding material that is not a draft, and 503 for a
  // deployment that has no workspace to open in the first place. Four codes because the four have
  // four different remedies: a 404 sends the caller to check an id, a gone workspace means the id
  // is right and the chain has to be started again (`write-gate.service.ts`'s
  // `WorkspaceGoneError`), a 400 sends the caller back to the tree it is drafting from, and a 503
  // is nothing the caller can do anything about at all. Every other error is rethrown as itself,
  // never dressed up as a caller mistake, which is the rule `kb.controller.ts`'s `asHttpError`
  // states for its own mapping.
  //
  // A chain another party opened is a 404 as well, and NOT a 403, and so is a chain that was opened
  // for somebody other than this caller. A 403 says "this exists and is not yours", which hands a
  // stranger holding a chain id the two things the id alone does not tell it: that the chain is
  // real, and that there is somebody else to go looking for. These routes already answer 404 for a
  // `(chain, id)` the store does not hold, so answering the same status here puts a foreign chain in
  // the same class as an id that names nothing.
  //
  // **And they now share one BODY, which is the half that was missing.** The messages the service
  // raises name no party, which was the rule this file stated, and the second live run showed that
  // naming no party is not the same as saying nothing. MEASURED, one caller and one chain: the
  // authorize and confirm routes answered "A chain opened for another party is authorized and
  // confirmed by that party and by nobody else", `refresh` answered "A chain is refreshed by the
  // party that opened it or by the party it was opened for, and this call is from neither", the
  // dispose route answered "A chain belongs to the party that opened it", and an invented chain id
  // answered "No chain ... was opened". So a stranger holding an id learned that the chain exists,
  // and WHICH relationship to it they lacked, which is whether it records a requester at all: three
  // foreign sentences are three facts the 404 was chosen to withhold. `NOT_ADDRESSABLE` below is the
  // one sentence all four now answer with, and the ones the service wrote go to the audit row and
  // the exception's `cause` instead, where the reader is entitled to them.
  private static asHttpError(err: unknown): unknown {
    if (
      err instanceof UnknownChainError ||
      err instanceof UnknownDraftError ||
      err instanceof ForeignChainError
    ) {
      return new NotFoundException(NOT_ADDRESSABLE, { cause: err })
    }
    if (err instanceof WorkspaceGoneError) {
      return new GoneException(err.message)
    }
    // 400 for the three ways a workspace can hold something that is not a draft: a tree with no
    // change in it (`EmptyDraftError`), a patch the parser cannot account for
    // (`MalformedPatchError`) and material that does not describe its own diff
    // (`DraftMaterialError`). They come out of the pure half of the package
    // (`core/kb/write/draft.ts`, `core/kb/write/diff.ts`) rather than out of the gate, which is
    // why they had been left unmapped.
    //
    // THE HOLE THIS CLOSES: unmapped, the commonest mistake an authoring agent makes, changing
    // nothing in the tree, reached the caller as a 500 "Internal server error" with the sentence
    // explaining it dropped. Nothing on this server is broken in that case.
    //
    // 400 and NOT 409, and that is the part worth stating: the request describes a workspace
    // state the CALLER controls and can correct, by editing the tree in the root it was handed
    // and asking for the draft again. A 409 would claim two parties disagree about the state of
    // something on this server, and there is no second party in it at all.
    //
    // The message travels, like the 503 above and for the same reason: it names what about the
    // material is not a draft, and it quotes a repository path at most, never a value of the
    // request and nothing of this host.
    if (
      err instanceof EmptyDraftError ||
      err instanceof MalformedPatchError ||
      err instanceof DraftMaterialError
    ) {
      return new BadRequestException(err.message)
    }
    // 503 for a deployment that has no workspace at all. THE HOLE THIS CLOSES: a deployment without
    // `KB_WIKI_BASE_URL` and `KB_WRITE_WORKSPACE_ROOT` is bound to `UnavailableWorkspacePort`, which
    // rejects BY NAME rather than pretending to succeed (`core/kb/write/workspace.port.ts`), and
    // `openChain` is the one route that opens a workspace. Unmapped, that named refusal reached the
    // caller as a 500 "Internal server error" with the message dropped, so the very first call of
    // the write path reported a server fault for a configuration a person can fix in a minute.
    //
    // 503 and not 500: nothing is broken, the capability is absent, and it is the deployment rather
    // than the request that has to change. The message travels because naming the two settings is
    // the whole point of that port; it names environment variables and never their values, so this
    // discloses nothing a caller could use.
    if (err instanceof WorkspaceUnavailable) {
      return new ServiceUnavailableException(err.message)
    }
    return err
  }
}

// The audit target of a draft route. The pair and nothing else: never the grant, which would write a
// credential down right after handing it out (plan decision 3), and never the patch or the pages,
// which would put a wiki page's text into a log read by everyone who can read the log.
function target(chain: string, id: string): string {
  return `${chain}/${id}`
}

// A refusal as it goes on the wire: the union exactly as the gate produced it, plus the one rendered
// sentence. Both call sites use this, so the two routes cannot answer a refusal in two shapes.
function refusalBody(refusal: WriteRefusal) {
  return { kind: 'refused' as const, refusal, message: renderRefusal(refusal) }
}

// The capped exit, with the sentence every other refusing outcome on this controller already
// carried. THE HOLE THIS CLOSES: `capped` went out raw, so the one exit a caller meets FIRST and
// the one that ENDS the request was the only one whose reader had to build a sentence out of the
// union. It is the same `renderRefusal` as everywhere else, so the cap has one text and not a
// second one written at whichever front end noticed first.
//
// The count comes off the FLAGGED DRAFT rather than from the cap or from anything this route
// knows: the store puts the flag on the draft the user is waiting at and that draft carries the
// rounds it was produced with (`draft-store.ts`'s `spendRound`), so this is the number the person
// actually spent.
//
// Additive, and the outcome travels on untouched next to it: `WP-40.5` reads `kind`, `draft` and
// `cap`, and a message added beside them changes nothing it already has. A `drafted` or `revised`
// outcome passes through with nothing added, because there is nothing to explain about it.
//
// `RefreshOutcome` joined the three since the refresh route below exists, and it had to: a refresh
// of a chain whose rounds have ended answers the same capped exit, out of the same store and with
// the same number on it. A second sentence written at whichever front end noticed first is exactly
// what this function exists to not have.
function withCapMessage<T extends DraftOutcome | FeedbackOutcome | RefreshOutcome>(outcome: T) {
  return outcome.kind === 'capped'
    ? {
        ...outcome,
        message: renderRefusal({ kind: 'cap-reached', rounds: outcome.draft.rounds }),
      }
    : outcome
}

// A required string field of a body this code does not control.
//
// The message names the FIELD and never the value. That is not politeness: `grant` goes through
// here, and a message quoting what it was handed would put a credential into an HTTP response, a log
// and an audit detail at once.
function requiredText(body: unknown, field: string): string {
  const value = fieldOf(body, field)
  if (typeof value !== 'string' || value.trim() === '') {
    throw new BadRequestException(`"${field}" is required and must be a non-empty string.`)
  }
  return value
}

// An optional string field, returned EXACTLY as it arrived when it is a string and absent otherwise.
// No trim and no default: see `authorize` for why `confirmedBy` must not be adjusted here. A blank
// or padded name is judged by `judgeConfirmation` in `write-gate.service.ts`, which trims,
// refuses a blank and compares the name against the caller, so leniency here would add a second
// answer to a question that already has one.
function optionalText(body: unknown, field: string): string | undefined {
  const value = fieldOf(body, field)
  return typeof value === 'string' ? value : undefined
}

// The request a chain descends from, when a person made one.
//
// Refused when it is present and blank rather than quietly dropped, which is the one place this
// route judges the value at all: the presence of the field is the caller signal the doc-review agent
// reads, so an empty string presents as the documentation agent while saying nothing, and it also
// trips the removals-only auto-approval of `UC-DOCGL-3`. A field of the wrong type is refused for
// the same reason and never coerced.
//
// It is NOT trimmed, unlike the blank test above. The value is rendered into the review prompt and
// read by a person, so what the caller wrote is what both of them should see. `ChainPromptError` in
// the store says the same thing for an in-process caller and is unreachable over this route, which
// is exactly how `ChainWikiError` already stands behind `requiredText(body, 'wiki')`.
function optionalPrompt(body: unknown): string | undefined {
  const value = fieldOf(body, 'userPrompt')
  if (value === undefined) {
    return undefined
  }
  if (typeof value !== 'string' || value.trim() === '') {
    throw new BadRequestException(
      '"userPrompt" is optional, and a present one must be a non-empty string: its presence is ' +
        'what tells the doc-review agent that a person asked for this change.',
    )
  }
  return value
}

// A path segment the router filled in. The router cannot match a route whose segment is empty, so
// this guards the case the router is not involved in at all: a direct caller of the method, and a
// segment that is whitespace, which reaches the store as an id nothing holds.
function requiredId(value: string, field = 'id'): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new BadRequestException(`"${field}" is required and must be a non-empty string.`)
  }
  return value
}

// One field of an unknown body. `unknown` rather than a declared interface, for the reason
// `kb-events.controller.ts`'s `parseWikiPageEvent` gives about its own payload: declaring a body as
// a type does not make it be that type, and a truthy-but-wrong-typed field has to be refused
// exactly like an absent one. A body that is not an object at all answers undefined for every
// field.
function fieldOf(body: unknown, field: string): unknown {
  return typeof body === 'object' && body !== null
    ? (body as Record<string, unknown>)[field]
    : undefined
}

// The page paths a caller declares to be imports (`UC-KNOW-31`): absent, or a list of non-blank
// strings. Anything else is refused by name rather than dropped, because a dropped list is an
// import the copy-state check never sees.
function optionalImports(body: unknown): string[] | undefined {
  const value = fieldOf(body, 'imports')
  if (value === undefined) return undefined
  if (
    !Array.isArray(value) ||
    !value.every((path) => typeof path === 'string' && path.trim() !== '')
  ) {
    throw new BadRequestException('imports must be a list of page paths')
  }
  return value.map((path: string) => path.trim())
}
