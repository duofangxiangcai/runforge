import {
  BadRequestException,
  ForbiddenException,
  GoneException,
  type HttpException,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  RequestMethod,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common'
import { HTTP_CODE_METADATA, METHOD_METADATA } from '@nestjs/common/constants'
import { AuditStore } from '../core/audit/audit.store'
import { AuthService } from '../core/governance/auth.service'
import { GovernanceService } from '../core/governance/governance.service'
import { MalformedPatchError } from '../core/kb/write/diff'
import { DraftMaterialError, EmptyDraftError } from '../core/kb/write/draft'
import { InMemoryDraftStore, UnknownChainError } from '../core/kb/write/draft-store'
import { DEFAULT_LAYER_RULES } from '../core/kb/write/layer'
import { UnavailableWorkspacePort } from '../core/kb/write/workspace.port'
import { renderRefusal } from '../core/kb/write/write-gate'
import {
  ForeignChainError,
  UnknownDraftError,
  WorkspaceGoneError,
  WriteGateService,
  type RefreshOutcome,
} from '../core/kb/write/write-gate.service'
import type { WriteCorpusPort } from '../core/kb/write/write-corpus'
import type {
  AuthorizeOutcome,
  ConfirmOutcome,
  DocReviewPort,
  Draft,
  DraftOutcome,
  FeedbackOutcome,
  WikiWriterPort,
  WorkspaceMaterial,
  WriteWorkspace,
  WriteWorkspacePort,
} from '../core/kb/write/write-shapes'
import { KB_WRITE_ACTIONS, KbWriteController } from './kb-write.controller'
import { expectHumanOnly } from '../core/governance/human-only.testing'

// The bounded-write actions, written out as literals rather than read off `KB_WRITE_ACTIONS`. The
// module registers that same constant, so a test that took the names from it could not see a route
// that audits under a name nobody registered, and an unregistered write action is a route that
// 403s forever (the `opts.write` branch of `GovernanceService.govern`).
const ACTIONS = [
  'kb.write.chain',
  'kb.write.draft',
  'kb.write.feedback',
  'kb.write.authorize',
  'kb.write.confirm',
  'kb.write.dispose',
  'kb.write.refresh',
] as const

const WIKI = 'general-wiki'
const CHAIN = 'chain-1'
const DRAFT_ID = 'draft-1'
const TOKEN = 'Bearer tok-wang'
// The one value in this file that must never be readable anywhere but in the request that carried
// it: not in a message, not in a log line, not in an audit row (plan decision 3 makes a leaked
// grant the power to forge the receipt every landed commit carries).
const GRANT = 'grant.for-one-write.SECRET-b3a9'

function draftOf(overrides: Partial<Draft> = {}): Draft {
  return {
    chain: CHAIN,
    id: DRAFT_ID,
    wiki: WIKI,
    base: 'f'.repeat(40),
    patch: '--- a/memory.md\n+++ b/memory.md\n',
    files: [{ path: 'memory.md', kind: 'modified', addedLines: 1, removedLines: 0 }],
    pages: [{ path: 'memory.md', content: '# memory\n' }],
    rounds: 0,
    // A REVIEWED draft, because that is the only kind a store holds: since 2026-09-10 the review
    // runs when the draft is produced, so a draft that got as far as being stored has either been
    // approved, been refused, or carries a mechanical finding that stopped it before the reviewer
    // (`core/kb/write/write-gate.service.ts`). A fixture with no verdict is none of those three,
    // and the gate refuses it as `review-refused` before it ever reaches the rule a case here is
    // about, which is what changed in the two two-party cases below.
    reviewRounds: 1,
    review: { kind: 'approved' },
    class: { kind: 'free' },
    checks: [],
    capped: false,
    createdAt: '2026-09-09T00:00:00.000Z',
    ...overrides,
  }
}

// What the doc-review agent says about the draft in the one case that runs the real gate through
// its own `draft` call. A constant, because the assertion is that this exact sentence reaches the
// caller: a message the route summarised or dropped is a draft whose reader cannot say why the
// review failed.
const REVIEW_REFUSAL = 'the page states a rule and sits in L5'

// An L5 page that passes all three mechanical checks, so the reviewer is reached at all: a
// mechanical finding refuses one step earlier and no reviewer is asked
// (`core/kb/write/write-gate.service.ts`). It owes a code-path record and carries one, it declares
// no half of a copy state, and the corpus this gate reads is empty.
const REVIEWED_PAGE = 'notes/retro.md'
const REVIEWED_LINE = 'the retro notes say what the team changed last week'
const REVIEWED_CONTENT = [
  '---',
  'code-paths:',
  "  - 'ai-workbench:backend/src/core/kb/**'",
  '---',
  '# Retro',
  '',
  REVIEWED_LINE,
  '',
].join('\n')

// Addition only: a removed line would force the draft, and this case is about the review and not
// about the class. The hunk counts have to match the body exactly or `parseUnifiedDiff` refuses it.
const REVIEWED_PATCH = [
  `diff --git a/${REVIEWED_PAGE} b/${REVIEWED_PAGE}`,
  'index 1111111..2222222 100644',
  `--- a/${REVIEWED_PAGE}`,
  `+++ b/${REVIEWED_PAGE}`,
  '@@ -1,1 +1,2 @@',
  ' # Retro',
  `+${REVIEWED_LINE}`,
  '',
].join('\n')

// The smallest workspace that can produce one draft. It fetches nothing and disposes of nothing,
// because the case it serves is about what the route answers for a reviewed draft; the workspace
// seam itself is proved in `core/kb/write/git-workspace.spec.ts`.
class OneDraftWorkspace implements WriteWorkspace {
  constructor(
    readonly chain: string,
    readonly wiki: string,
    readonly base = 'f'.repeat(40),
    readonly root = `/srv/kb/agent/${chain}`,
  ) {}

  async material(): Promise<WorkspaceMaterial> {
    return {
      wiki: this.wiki,
      base: this.base,
      patch: REVIEWED_PATCH,
      pages: [{ path: REVIEWED_PAGE, content: REVIEWED_CONTENT }],
    }
  }

  async refresh(): Promise<{ head: string }> {
    return { head: this.base }
  }

  async dispose(): Promise<void> {}
}

class OneDraftWorkspacePort implements WriteWorkspacePort {
  async open(wiki: string, chain: string): Promise<WriteWorkspace> {
    return new OneDraftWorkspace(chain, wiki)
  }
}

// Every method of the gate as a jest.fn, so a route's arguments are observable. The gate's own
// decisions are proved in `core/kb/write/write-gate.service.spec.ts`; what these tests judge is
// what the route hands it and what it does with the answer.
interface GateDouble {
  openChain: jest.Mock
  draft: jest.Mock
  feedback: jest.Mock
  authorize: jest.Mock
  confirm: jest.Mock
  dispose: jest.Mock
  refresh: jest.Mock
}

function gateDouble(overrides: Partial<GateDouble> = {}): GateDouble {
  return {
    openChain: jest.fn(async () => ({ chain: CHAIN, root: '/srv/kb/agent/chain-1', base: 'f0' })),
    // A `DraftOutcome` and not a bare `Draft`: the round budget of `UC-KNOW-30` is spent by every
    // draft after the first, so this route answers `capped` too (`write-shapes.ts`).
    draft: jest.fn(async (): Promise<DraftOutcome> => ({ kind: 'drafted', draft: draftOf() })),
    feedback: jest.fn(
      async (): Promise<FeedbackOutcome> => ({ kind: 'revised', draft: draftOf() }),
    ),
    authorize: jest.fn(
      async (): Promise<AuthorizeOutcome> => ({ kind: 'authorized', grant: GRANT, expiresAt: 1 }),
    ),
    confirm: jest.fn(
      async (): Promise<ConfirmOutcome> => ({ kind: 'written', commit: 'abc', grantId: 'r1' }),
    ),
    dispose: jest.fn(async () => undefined),
    // `current` is the ordinary answer: the wiki has not moved past the chain, so nothing is
    // produced and the caller keeps the draft it holds.
    refresh: jest.fn(async (): Promise<RefreshOutcome> => ({ kind: 'current', head: 'f0' })),
    ...overrides,
  }
}

interface Harness {
  controller: KbWriteController
  gate: GateDouble
  audit: AuditStore
  governance: GovernanceService
}

// `register` false is the deployment where somebody added a route and forgot the module's
// `registerWrite`. It is a real state to test rather than a hypothetical: the envelope refuses the
// call, so the route is a permanent 403.
function harness(gate: GateDouble = gateDouble(), register = true): Harness {
  const audit = new AuditStore()
  const governance = new GovernanceService(audit)
  if (register) {
    governance.registerWrite(...ACTIONS)
  }
  const auth = new AuthService()
  auth.register('tok-wang', { username: 'wang', role: 'CN Developer', side: 'CN' })
  auth.register('tok-bot', { username: 'bot', role: 'Agent', side: 'CN', via: 'agent' })
  const controller = new KbWriteController(auth, governance, gate as unknown as WriteGateService)
  return { controller, gate, audit, governance }
}

// The bodies this route layer has to refuse on its own. Held as a typed table so each entry stays
// one call the compiler checks, rather than an `it.each` literal whose element type collapses into a
// union the callback cannot invoke.
const BAD_REQUESTS: [string, (c: KbWriteController) => unknown][] = [
  ['a chain without a wiki', (c) => c.openChain({}, TOKEN)],
  ['a wiki that is not a string', (c) => c.openChain({ wiki: 7 }, TOKEN)],
  ['a blank wiki', (c) => c.openChain({ wiki: '  ' }, TOKEN)],
  ['a draft without a chain', (c) => c.draft({}, TOKEN)],
  ['a chain that is not a string', (c) => c.draft({ chain: null }, TOKEN)],
  ['feedback without a chain', (c) => c.feedback(DRAFT_ID, {}, TOKEN)],
  ['authorize without a chain', (c) => c.authorize(DRAFT_ID, {}, TOKEN)],
  ['confirm without a chain', (c) => c.confirm(DRAFT_ID, { grant: GRANT }, TOKEN)],
  ['confirm without a grant', (c) => c.confirm(DRAFT_ID, { chain: CHAIN }, TOKEN)],
  ['a grant that is not a string', (c) => c.confirm(DRAFT_ID, { chain: CHAIN, grant: 42 }, TOKEN)],
  ['a blank draft id', (c) => c.feedback('  ', { chain: CHAIN }, TOKEN)],
  ['a blank chain on the dispose route', (c) => c.dispose('', TOKEN)],
  ['a blank chain on the refresh route', (c) => c.refresh('  ', TOKEN)],
  ['a body that is not an object at all', (c) => c.draft('chain-1', TOKEN)],
]

// The three routes only the party that opened a chain may call, held as the same kind of typed
// table as `BAD_REQUESTS` and for the same reason. `authorize` and `confirm` are deliberately NOT
// in here: the deciding person of `UC-KNOW-29` is not the opener
// (know-knowledge-and-context-architecture.md:831-835), so binding those two to the OPENER would
// make the two-party rule impossible to satisfy.
//
// They raise `ForeignChainError` all the same since 2026-09-18, for the other party a chain can
// record: the person it was opened FOR (`write-gate.service.ts`'s `requireRequester`). That is a
// rule about a different name and it has its own case below, because these three refuse every
// caller but the opener while those two refuse every caller but the requester, and only on a chain
// that records one.
const OPENER_ONLY: [string, (c: KbWriteController) => unknown][] = [
  ['draft', (c) => c.draft({ chain: CHAIN }, TOKEN)],
  ['feedback', (c) => c.feedback(DRAFT_ID, { chain: CHAIN }, TOKEN)],
  ['dispose', (c) => c.dispose(CHAIN, TOKEN)],
]

// A REAL `WriteGateService` over an in-memory store, for the two rules whose failure mode is a hole
// rather than a wrong shape: the two parties of `UC-KNOW-29` and the rendered refusal. `authorize`
// needs no workspace (it resolves the draft out of the store), so the workspace port defaults to a
// stub that says so if anything reaches it, and is overridable for the one case that is ABOUT the
// workspace seam.
function realGate(opts: {
  drafts: InMemoryDraftStore
  audit: AuditStore
  review?: DocReviewPort
  writer?: WikiWriterPort
  workspaces?: WriteWorkspacePort
}): WriteGateService {
  // Overridable because one case needs the workspace seam to be the REAL refusal of an unconfigured
  // deployment (`UnavailableWorkspacePort`) rather than a stub that says "not used here".
  const workspaces: WriteWorkspacePort = opts.workspaces ?? {
    open: async () => {
      throw new Error('these tests never open a workspace')
    },
  }
  const corpus: WriteCorpusPort = {
    pages: async () => [],
    page: async () => undefined,
  }
  const review: DocReviewPort = opts.review ?? { review: async () => ({ kind: 'approved' }) }
  const writer: WikiWriterPort = opts.writer ?? {
    write: async () => ({ kind: 'written', commit: 'abc', grantId: 'r1' }),
  }
  return new WriteGateService(opts.drafts, workspaces, review, writer, corpus, opts.audit, {
    grantSecret: 'a-grant-secret-long-enough-to-sign-with',
    layerRules: DEFAULT_LAYER_RULES,
  })
}

// The status Nest will actually answer with for a handler: the `@HttpCode` metadata when the route
// sets one, and otherwise the DEFAULT of its HTTP method, which is 201 for `@Post` and 200 for
// everything else. Resolving the default in here rather than asserting `undefined` is what makes the
// table below state what a caller SEES, instead of restating which decorators happen to be present.
function statusOf(handler: (...args: never[]) => unknown): number {
  const code = Reflect.getMetadata(HTTP_CODE_METADATA, handler) as number | undefined
  const method = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined
  return code ?? (method === RequestMethod.POST ? 201 : 200)
}

// Every route of this controller with the status its answer carries. A table rather than seven
// assertions, because the point is the CONTRAST: one route creates something and six do not.
//
// The expected status comes SECOND so that the `it.each` title reads as a sentence; a handler in the
// title's place prints as NaN.
const ROUTE_STATUS: [string, number, (...args: never[]) => unknown][] = [
  // The one deliberate 201 on this controller: a chain and its workspace are genuinely created by
  // this call, and the response even names the directory that now exists.
  ['openChain', 201, KbWriteController.prototype.openChain],
  ['draft', 200, KbWriteController.prototype.draft],
  ['feedback', 200, KbWriteController.prototype.feedback],
  ['authorize', 200, KbWriteController.prototype.authorize],
  ['confirm', 200, KbWriteController.prototype.confirm],
  // The way out of a `stale-base` refusal. 200 and not 201: the commonest answer is `current`,
  // which creates nothing, and the answer that produces a draft produces it inside a chain that
  // already exists.
  ['refresh', 200, KbWriteController.prototype.refresh],
  // No `@HttpCode` and none needed: `@Delete` already defaults to 200, and this route answers a
  // body (`{ disposed: true }`) that a 204 would forbid.
  ['dispose', 200, KbWriteController.prototype.dispose],
]

describe('KbWriteController, the status each route answers with', () => {
  // THE HOLE THESE CASES CLOSE: none of the five POST routes carried an `@HttpCode`, so Nest
  // answered 201 Created for a refusal and for a capped chain alike. That contradicts this
  // controller's own contract paragraph, "A refusal is a 200 carrying the union, not an HTTP error
  // status", and the same sentence in the design record
  // (`docs/superpowers/specs/2026-09-09-kb-write-gate-design.md:223`): a `no-grant` or a
  // `needs-human-confirmation` is the gate declining to write anything, and a dashboard counting
  // 201s would count each of those as a creation. The sibling receiver already got this right
  // (`kb-events.controller.ts` uses `@HttpCode(HttpStatus.ACCEPTED)`).
  //
  // Read off the ROUTING METADATA rather than through a real Nest application, which is the pattern
  // `workflow/approval/approval.controller.spec.ts:204-215` established for exactly this question.
  // Two reasons. The metadata is not a restatement of the source here: it is the value Nest's router
  // reads to set the status, and a missing decorator resolves through `statusOf` to the 201 a caller
  // would really receive, so the pre-fix state fails these cases. And the rest of this file builds
  // the controller by hand with doubles, so standing up an application would mean wiring the whole
  // module graph (workspace, corpus, reviewer, writer, config) for a number the router takes from
  // the metadata anyway. `bootstrap.spec.ts` goes over real HTTP because its second question, the
  // request body limit, is invisible in metadata; this one is not.
  it.each(ROUTE_STATUS)('answers %s with %i', (_name, expected, handler) => {
    expect(statusOf(handler)).toBe(expected)
  })

  // Stated separately from the table because it is the rule and not a per-route fact: a 201 says
  // "something was created and here it is". Only the chain route can say that.
  it('claims a creation on the chain route alone', () => {
    const created = ROUTE_STATUS.filter(([, status]) => status === 201).map(([name]) => name)
    expect(created).toEqual(['openChain'])
  })
})

describe('KbWriteController, a deployment with no workspace configured', () => {
  // THE HOLE THIS CLOSES: `UnavailableWorkspacePort` is what a deployment without
  // `KB_WIKI_BASE_URL` and `KB_WRITE_WORKSPACE_ROOT` gets, and it refuses BY NAME on purpose
  // (`core/kb/write/workspace.port.ts`). `asHttpError` did not map that error, so the first route
  // of the whole write path answered 500 "Internal server error" and swallowed the message, which
  // turned a configuration a person can fix in a minute into a server fault nobody can act on.
  //
  // The real port and the real gate, not a double throwing the error: what is being proved is that
  // the refusal survives the trip from the seam through the gate to the status, and a double would
  // have proved only that `asHttpError` maps a class.
  function unconfigured(): KbWriteController {
    const audit = new AuditStore()
    const drafts = new InMemoryDraftStore({ newChainId: () => CHAIN })
    const governance = new GovernanceService(audit)
    governance.registerWrite(...ACTIONS)
    const auth = new AuthService()
    auth.register('tok-wang', { username: 'wang', role: 'CN Developer', side: 'CN' })
    const gate = realGate({ drafts, audit, workspaces: new UnavailableWorkspacePort() })
    return new KbWriteController(auth, governance, gate)
  }

  it('answers 503 rather than 500 when no wiki workspace is configured', async () => {
    const err = await unconfigured()
      .openChain({ wiki: WIKI }, TOKEN)
      .catch((e: unknown) => e)

    expect(err).toBeInstanceOf(ServiceUnavailableException)
    expect(err).not.toBeInstanceOf(InternalServerErrorException)
    expect((err as HttpException).getStatus()).toBe(503)
  })

  // The status alone would send the reader to the logs. Asserted on the RESPONSE BODY rather than
  // on `err.message`, because the body is the half that a plain `Error` loses: Nest answers an
  // unmapped error with its own generic payload, so the port's careful sentence about the two
  // settings never left the server before this mapping existed.
  it('puts the two settings somebody has to set into the body', async () => {
    const err = await unconfigured()
      .openChain({ wiki: WIKI }, TOKEN)
      .catch((e: unknown) => e as HttpException)

    const body = JSON.stringify((err as HttpException).getResponse())
    expect(body).toContain('KB_WIKI_BASE_URL')
    expect(body).toContain('KB_WRITE_WORKSPACE_ROOT')
    expect(body).not.toContain('Internal server error')
  })
})

describe('KbWriteController, authentication at the front', () => {
  // The 401 is thrown SYNCHRONOUSLY, before the body is even looked at, which is the property the
  // read side has too (`kb.controller.ts:48-49`). Asserted as a synchronous throw rather than a
  // rejected promise, because a route that authenticated inside the envelope would already have
  // appended an audit row and called the gate by the time it refused.
  it('rejects every route unauthenticated, and the gate is never reached', () => {
    const { controller, gate, audit } = harness()
    expect(() => controller.openChain({ wiki: WIKI }, undefined)).toThrow(UnauthorizedException)
    expect(() => controller.draft({ chain: CHAIN }, undefined)).toThrow(UnauthorizedException)
    expect(() => controller.feedback(DRAFT_ID, { chain: CHAIN }, undefined)).toThrow(
      UnauthorizedException,
    )
    expect(() => controller.authorize(DRAFT_ID, { chain: CHAIN }, undefined)).toThrow(
      UnauthorizedException,
    )
    expect(() => controller.confirm(DRAFT_ID, { chain: CHAIN, grant: GRANT }, undefined)).toThrow(
      UnauthorizedException,
    )
    expect(() => controller.dispose(CHAIN, undefined)).toThrow(UnauthorizedException)

    expect(gate.openChain).not.toHaveBeenCalled()
    expect(gate.draft).not.toHaveBeenCalled()
    expect(gate.feedback).not.toHaveBeenCalled()
    expect(gate.authorize).not.toHaveBeenCalled()
    expect(gate.confirm).not.toHaveBeenCalled()
    expect(gate.dispose).not.toHaveBeenCalled()
    expect(audit.list()).toHaveLength(0)
  })

  it('rejects a bearer this deployment does not know', () => {
    const { controller } = harness()
    expect(() => controller.openChain({ wiki: WIKI }, 'Bearer tok-nobody')).toThrow(
      UnauthorizedException,
    )
  })
})

describe('KbWriteController, the governance envelope', () => {
  it('audits each route under its own bounded-write action, with the caller as the actor', async () => {
    const { controller, audit } = harness()
    await controller.openChain({ wiki: WIKI }, TOKEN)
    await controller.draft({ chain: CHAIN }, TOKEN)
    await controller.feedback(DRAFT_ID, { chain: CHAIN }, TOKEN)
    await controller.authorize(DRAFT_ID, { chain: CHAIN }, TOKEN)
    await controller.confirm(DRAFT_ID, { chain: CHAIN, grant: GRANT }, TOKEN)
    await controller.dispose(CHAIN, TOKEN)
    await controller.refresh(CHAIN, TOKEN)

    expect(audit.list().map((row) => row.action)).toEqual([...ACTIONS])
    expect(audit.list().every((row) => row.actor === 'wang')).toBe(true)
    expect(audit.list().every((row) => row.outcome === 'ok')).toBe(true)
  })

  // The whole point of `write: true`. Without it the bounded-write allow-list is not consulted and
  // an unregistered action would sail through, which would make the module's `registerWrite` (and
  // therefore the allow-list) decorative for this entire path.
  it('refuses every route when the action is not on the bounded-write allow-list', async () => {
    const { controller, gate } = harness(gateDouble(), false)
    await expect(controller.openChain({ wiki: WIKI }, TOKEN)).rejects.toThrow(ForbiddenException)
    await expect(controller.draft({ chain: CHAIN }, TOKEN)).rejects.toThrow(ForbiddenException)
    await expect(controller.feedback(DRAFT_ID, { chain: CHAIN }, TOKEN)).rejects.toThrow(
      ForbiddenException,
    )
    await expect(controller.authorize(DRAFT_ID, { chain: CHAIN }, TOKEN)).rejects.toThrow(
      ForbiddenException,
    )
    await expect(
      controller.confirm(DRAFT_ID, { chain: CHAIN, grant: GRANT }, TOKEN),
    ).rejects.toThrow(ForbiddenException)
    await expect(controller.dispose(CHAIN, TOKEN)).rejects.toThrow(ForbiddenException)
    await expect(controller.refresh(CHAIN, TOKEN)).rejects.toThrow(ForbiddenException)

    expect(gate.draft).not.toHaveBeenCalled()
    expect(gate.confirm).not.toHaveBeenCalled()
    expect(gate.refresh).not.toHaveBeenCalled()
  })

  it('records the chain and the draft as the target, never the grant', async () => {
    const { controller, audit } = harness()
    await controller.confirm(DRAFT_ID, { chain: CHAIN, grant: GRANT }, TOKEN)
    expect(audit.list()[0].target).toBe(`${CHAIN}/${DRAFT_ID}`)
  })
})

describe('KbWriteController, the body it validates by hand', () => {
  // This app has no global validation pipe, so a route that did not check its own body would hand
  // `undefined` to the gate and turn a caller's typo into a store error or, worse, into a chain
  // opened on the wiki named by whatever `String(undefined)` produces downstream.
  it.each(BAD_REQUESTS)('400s %s, and the gate is never reached', (_name, call) => {
    const { controller, gate, audit } = harness()
    expect(() => call(controller)).toThrow(BadRequestException)
    for (const method of Object.values(gate)) {
      expect(method).not.toHaveBeenCalled()
    }
    // Not audited, on the same footing as the 400 in `kb.controller.ts`'s `translation` route: a
    // request whose own arguments do not hold together never reached the knowledge base, so there
    // is no write to record.
    expect(audit.list()).toHaveLength(0)
  })

  it('names the field it refuses and never echoes the value back', () => {
    const { controller } = harness()
    const err = (() => {
      try {
        void controller.confirm(DRAFT_ID, { chain: CHAIN, grant: 42 }, TOKEN)
        return null
      } catch (e) {
        return e as BadRequestException
      }
    })()
    expect(err?.message).toContain('grant')
    expect(err?.message).not.toContain('42')
  })
})

describe('KbWriteController, the routes', () => {
  // The one place the routes and the module meet. The module registers `KB_WRITE_ACTIONS`, the
  // routes audit under it, and `ACTIONS` above is written out by hand, so a route that audits under
  // a seventh name shows up here instead of as a permanent 403 in production.
  it('exports exactly the bounded-write actions its routes use', () => {
    expect(Object.values(KB_WRITE_ACTIONS).sort()).toEqual([...ACTIONS].sort())
  })

  it('opens a chain and answers the chain, its workspace root and its base', async () => {
    const { controller, gate } = harness()
    expect(await controller.openChain({ wiki: WIKI }, TOKEN)).toEqual({
      chain: CHAIN,
      root: '/srv/kb/agent/chain-1',
      base: 'f0',
    })
    // The actor is the AUTHENTICATED caller and never a field of the body: the chain's opener is
    // what `judgeConfirmation` weighs a confirmation against, and what `requireOwnChain`
    // admits to the chain (both in `write-gate.service.ts`), so a body-supplied opener would let a
    // caller record a stranger as the party whose confirmation and whose workspace these are.
    expect(gate.openChain).toHaveBeenCalledWith({ wiki: WIKI, actor: 'wang' })
  })

  it('carries an optional user prompt onto the chain', async () => {
    const { controller, gate } = harness()
    await controller.openChain({ wiki: WIKI, userPrompt: 'drop the stale deploy note' }, TOKEN)
    expect(gate.openChain).toHaveBeenCalledWith({
      wiki: WIKI,
      actor: 'wang',
      userPrompt: 'drop the stale deploy note',
    })
  })

  it('opens a chain with no prompt key at all when the body carries none', async () => {
    const { controller, gate } = harness()
    await controller.openChain({ wiki: WIKI }, TOKEN)
    expect(gate.openChain).toHaveBeenCalledWith({ wiki: WIKI, actor: 'wang' })
  })

  it('refuses a prompt that is present and blank rather than dropping it', () => {
    const { controller } = harness()
    expect(() => controller.openChain({ wiki: WIKI, userPrompt: '  ' }, TOKEN)).toThrow(
      BadRequestException,
    )
    expect(() => controller.openChain({ wiki: WIKI, userPrompt: 7 }, TOKEN)).toThrow(
      BadRequestException,
    )
  })

  it('carries the declared imports onto the chain and refuses a list that is not page paths', () => {
    const { controller, gate } = harness()
    void controller.openChain({ wiki: WIKI, imports: ['guidelines/a.md'] }, TOKEN)
    expect(gate.openChain).toHaveBeenCalledWith({
      wiki: WIKI,
      actor: 'wang',
      imports: ['guidelines/a.md'],
    })
    for (const imports of ['guidelines/a.md', [7], ['  ']]) {
      expect(() => controller.openChain({ wiki: WIKI, imports }, TOKEN)).toThrow(
        BadRequestException,
      )
    }
  })

  it('drafts, gives feedback and confirms through the chain the body names', async () => {
    const { controller, gate } = harness()
    await controller.draft({ chain: CHAIN }, TOKEN)
    await controller.feedback(DRAFT_ID, { chain: CHAIN }, TOKEN)
    await controller.confirm(DRAFT_ID, { chain: CHAIN, grant: GRANT }, TOKEN)

    // The actor is the AUTHENTICATED caller, because `draft`, `feedback` and `dispose` are the
    // calls only the party that opened the chain may make (`write-gate.service.ts`'s
    // `ForeignChainError`): a route taking it from the body instead would hand the gate a party the
    // request never authenticated, and the gate would then refuse the opener and admit whoever
    // typed the opener's name.
    expect(gate.draft).toHaveBeenCalledWith({ chain: CHAIN, actor: 'wang' })
    expect(gate.feedback).toHaveBeenCalledWith({ chain: CHAIN, id: DRAFT_ID, actor: 'wang' })
    expect(gate.confirm).toHaveBeenCalledWith({
      chain: CHAIN,
      id: DRAFT_ID,
      actor: 'wang',
      grant: GRANT,
    })
  })

  // THE HOLE THESE THREE CLOSE. `write-gate.ts`'s `stale-base` message tells its reader to "refresh
  // this chain ... and authorize the draft that comes out". For a day that named nothing: no route
  // here, no `kb.write.refresh` on the allow-list, and `WriteGateService.refresh` referenced by its
  // own spec and by nothing else. A person holding that refusal was given an instruction nobody
  // could carry out, which is worse than the sentence it replaced.
  it('refreshes the chain the path names, under the authenticated caller', async () => {
    const { controller, gate } = harness()

    expect(await controller.refresh(CHAIN, TOKEN)).toEqual({ kind: 'current', head: 'f0' })

    // The actor is the AUTHENTICATED caller and never a field of the body: the gate admits the
    // party that opened the chain and the party it was opened for, and a caller-supplied actor
    // would let anyone holding a chain id name one of them and move the tree.
    expect(gate.refresh).toHaveBeenCalledWith({ chain: CHAIN, actor: 'wang' })
  })

  it('answers the refreshed draft whole, so the caller can authorize the one that came out', async () => {
    const refreshed = draftOf({ id: 'draft-2', base: 'a'.repeat(40) })
    const { controller } = harness(
      gateDouble({
        refresh: jest.fn(
          async (): Promise<RefreshOutcome> => ({
            kind: 'refreshed',
            head: 'a0',
            draft: refreshed,
          }),
        ),
      }),
    )

    // The union travels untouched, which is what makes the refusal's last clause actionable: the
    // draft that comes out has a new id, and the caller authorizes THAT one.
    expect(await controller.refresh(CHAIN, TOKEN)).toEqual({
      kind: 'refreshed',
      head: 'a0',
      draft: refreshed,
    })
  })

  it('renders the capped sentence on a refresh, like the two drafting routes do', async () => {
    const capped = draftOf({ capped: true, rounds: 3 })
    const { controller } = harness(
      gateDouble({
        refresh: jest.fn(
          async (): Promise<RefreshOutcome> => ({ kind: 'capped', draft: capped, cap: 3 }),
        ),
      }),
    )

    // One text for the cap and not a second one written at whichever front end noticed first: it is
    // the same `renderRefusal` the draft and feedback routes already fold in (`withCapMessage`).
    expect(await controller.refresh(CHAIN, TOKEN)).toEqual({
      kind: 'capped',
      draft: capped,
      cap: 3,
      message: renderRefusal({ kind: 'cap-reached', rounds: 3 }),
    })
  })

  it('disposes a chain, and says so again for a chain that is already gone', async () => {
    const { controller, gate } = harness()
    expect(await controller.dispose(CHAIN, TOKEN)).toEqual({ disposed: true })
    expect(await controller.dispose(CHAIN, TOKEN)).toEqual({ disposed: true })
    expect(gate.dispose).toHaveBeenNthCalledWith(1, { chain: CHAIN, actor: 'wang' })
    expect(gate.dispose).toHaveBeenCalledTimes(2)
  })
})

describe('KbWriteController, the confirmation of a second party', () => {
  // `UC-KNOW-29` over the workbench interface: "the caller and the deciding person are two parties,
  // which is the case the forced classes exist for"
  // (know-knowledge-and-context-architecture.md:833-835). A route that defaulted `confirmedBy` to
  // its caller would hand every caller its own confirmation, and every forced class of
  // `UC-KNOW-12` would be decorative. This is the test where failing open is the hole.
  it('passes no confirmedBy when the body carries none', async () => {
    const { controller, gate } = harness()
    await controller.authorize(DRAFT_ID, { chain: CHAIN }, TOKEN)
    // The WHOLE argument, so a field the route invents shows up here. `viaAgent` is in it because
    // the route now passes that fact as well, and false is what an ordinary bearer produces.
    expect(gate.authorize).toHaveBeenCalledWith({
      chain: CHAIN,
      id: DRAFT_ID,
      actor: 'wang',
      confirmedBy: undefined,
      viaAgent: false,
    })
  })

  it('passes the confirmedBy of the body through untouched', async () => {
    const { controller, gate } = harness()
    await controller.authorize(DRAFT_ID, { chain: CHAIN, confirmedBy: ' Chen ' }, TOKEN)
    expect(gate.authorize).toHaveBeenCalledWith(expect.objectContaining({ confirmedBy: ' Chen ' }))
  })

  it('drops a confirmedBy that is not a string rather than making one up', async () => {
    const { controller, gate } = harness()
    await controller.authorize(DRAFT_ID, { chain: CHAIN, confirmedBy: 42 }, TOKEN)
    expect(gate.authorize).toHaveBeenCalledWith(expect.objectContaining({ confirmedBy: undefined }))
  })

  // The hole these two cases close: `Identity.via` is set when a principal acts THROUGH an agent run
  // (`core/governance/identity.ts`), and this route dropped it, so the forced confirmation of
  // `UC-KNOW-29` was satisfied by any second authenticated principal, an agent run under a person's
  // identity included. "That person reads the draft ... and the confirmation grants the write"
  // (know-knowledge-and-context-architecture.md:831-835), and a run is not a person reading.
  //
  // The route PASSES the fact and does not refuse the call: an agent is the ordinary caller here and
  // authorizes the free drafts of `UC-KNOW-12` perfectly legitimately, so the refusal belongs to the
  // draft that needs a person and not to the route (`write-gate.service.ts`'s
  // `judgeConfirmation` argues the choice where the rule lives).
  it('tells the gate whether the caller is acting through an agent run', async () => {
    const { controller, gate } = harness()
    await controller.authorize(DRAFT_ID, { chain: CHAIN, confirmedBy: 'wang' }, TOKEN)
    expect(gate.authorize).toHaveBeenCalledWith(expect.objectContaining({ viaAgent: false }))
  })

  // Ruling D2: authorize is NOT a person-only route; an agent authorizes a FREE draft (UC-KNOW-12).
  it('lets an agent run authorize a free draft, and the route is not behind @HumanOnly', async () => {
    const { controller, gate } = harness()
    const out = (await controller.authorize(DRAFT_ID, { chain: CHAIN }, 'Bearer tok-bot')) as {
      kind: string
    }
    expect(out.kind).toBe('authorized')
    expect(gate.authorize).toHaveBeenCalledWith(expect.objectContaining({ viaAgent: true }))
    expect(Reflect.getMetadata('__guards__', KbWriteController.prototype.authorize)).toBeUndefined()
  })

  it('refuses a forced draft an agent run confirms, even under the deciding person identity', async () => {
    const audit = new AuditStore()
    const drafts = new InMemoryDraftStore({ newChainId: () => CHAIN })
    const record = await drafts.openChain(WIKI, 'wang')
    await drafts.put(
      draftOf({
        chain: record.chain,
        class: {
          kind: 'forced',
          reasons: [{ kind: 'rule-layer', path: 'guidelines/style.md', layer: 'L3' }],
        },
      }),
    )
    const governance = new GovernanceService(audit)
    governance.registerWrite(...ACTIONS)
    const auth = new AuthService()
    // The SAME person, twice: once at their own keyboard, once as the principal a session runs
    // under. Only `via` differs, which is what makes this a case about the agent run and not about
    // the name.
    auth.register('tok-chen', { username: 'chen', role: 'DE Developer', side: 'DE' })
    auth.register('tok-chen-agent', {
      username: 'chen',
      role: 'DE Developer',
      side: 'DE',
      via: 'agent',
    })
    const controller = new KbWriteController(auth, governance, realGate({ drafts, audit }))

    const byRun = (await controller.authorize(
      DRAFT_ID,
      { chain: CHAIN, confirmedBy: 'chen' },
      'Bearer tok-chen-agent',
    )) as { kind: string; refusal?: { kind: string }; message?: string }

    expect(byRun.kind).toBe('refused')
    expect(byRun.refusal?.kind).toBe('needs-human-confirmation')
    // A 200 carrying the union, like every other refusal on this controller, and the rendered
    // sentence names the page whose rule layer forced it.
    expect(byRun.message).toContain('guidelines/style.md')

    // The same person, at their own keyboard, still confirms it. Without this half a route that
    // refused every `authorize` would pass the first half.
    const inPerson = (await controller.authorize(
      DRAFT_ID,
      { chain: CHAIN, confirmedBy: 'chen' },
      'Bearer tok-chen',
    )) as { kind: string; grant?: string }
    expect(inPerson.kind).toBe('authorized')
    expect(inPerson.grant).toBeTruthy()
  })

  it('refuses a forced draft the caller confirms itself, and authorizes one the deciding person confirms', async () => {
    const audit = new AuditStore()
    const drafts = new InMemoryDraftStore({ newChainId: () => CHAIN })
    const record = await drafts.openChain(WIKI, 'wang')
    await drafts.put(
      draftOf({
        chain: record.chain,
        class: {
          kind: 'forced',
          reasons: [{ kind: 'rule-layer', path: 'guidelines/style.md', layer: 'L3' }],
        },
      }),
    )
    const governance = new GovernanceService(audit)
    governance.registerWrite(...ACTIONS)
    const auth = new AuthService()
    auth.register('tok-wang', { username: 'wang', role: 'CN Developer', side: 'CN' })
    // The deciding person needs a bearer of their own, because the confirmation is theirs to GIVE:
    // the service counts it only when the caller of `authorize` bears the name in `confirmedBy`
    // (know-knowledge-and-context-architecture.md:831-835), so over HTTP that person has to be the
    // one authenticated on the request.
    auth.register('tok-chen', { username: 'chen', role: 'DE Developer', side: 'DE' })
    const controller = new KbWriteController(auth, governance, realGate({ drafts, audit }))

    const itself = (await controller.authorize(
      DRAFT_ID,
      { chain: CHAIN, confirmedBy: 'wang' },
      TOKEN,
    )) as { kind: string; refusal?: { kind: string } }
    expect(itself.kind).toBe('refused')
    expect(itself.refusal?.kind).toBe('needs-human-confirmation')

    // The opener naming somebody else is refused too, and this is the case where failing open would
    // be the hole: while `confirmedBy` was free text weighed against the opener alone, the party
    // that opened the chain could authorize its own forced draft by naming a colleague who never
    // saw the draft.
    const named = (await controller.authorize(
      DRAFT_ID,
      { chain: CHAIN, confirmedBy: 'chen' },
      TOKEN,
    )) as { kind: string; refusal?: { kind: string } }
    expect(named.kind).toBe('refused')
    expect(named.refusal?.kind).toBe('needs-human-confirmation')

    const second = (await controller.authorize(
      DRAFT_ID,
      { chain: CHAIN, confirmedBy: 'chen' },
      'Bearer tok-chen',
    )) as { kind: string; grant?: string }
    expect(second.kind).toBe('authorized')
    expect(second.grant).toBeTruthy()
  })
})

describe('KbWriteController, a refusal is an outcome and not an HTTP error', () => {
  // Plan section 5.2: the discriminated union is the contract `WP-40.5` and `WP-40.6` build
  // against. Mapping seven refusal kinds onto status codes would invent a second vocabulary for the
  // same thing, and a caller would then have to read both.
  it('answers a refused authorize as a resolved body carrying the union and the rendered message', async () => {
    const refusal = { kind: 'writer-unavailable' } as const
    const gate = gateDouble({
      authorize: jest.fn(async (): Promise<AuthorizeOutcome> => ({ kind: 'refused', refusal })),
    })
    const { controller, audit } = harness(gate)

    const body = await controller.authorize(DRAFT_ID, { chain: CHAIN }, TOKEN)

    expect(body).toEqual({ kind: 'refused', refusal, message: renderRefusal(refusal) })
    // Still `ok` in the audit, because the CALL succeeded: the gate's own verdict row is the one
    // that says refused (`write-gate.service.ts:106-113` keeps the two records deliberately apart).
    expect(audit.list()[0].outcome).toBe('ok')
  })

  it('answers a refused confirm the same way', async () => {
    const refusal = { kind: 'no-grant' } as const
    const gate = gateDouble({
      confirm: jest.fn(async (): Promise<ConfirmOutcome> => ({ kind: 'refused', refusal })),
    })
    const { controller } = harness(gate)

    expect(await controller.confirm(DRAFT_ID, { chain: CHAIN, grant: GRANT }, TOKEN)).toEqual({
      kind: 'refused',
      refusal,
      message: renderRefusal(refusal),
    })
  })

  it('answers a capped chain as the capped outcome, with the flagged draft in it', async () => {
    const capped = draftOf({ capped: true, rounds: 10 })
    const gate = gateDouble({
      feedback: jest.fn(
        async (): Promise<FeedbackOutcome> => ({ kind: 'capped', draft: capped, cap: 10 }),
      ),
    })
    const { controller } = harness(gate)

    // The rendered sentence travels with it, exactly as it does with a refusal. The hole this
    // closes: every refusal on this controller carries a `message` and the capped exit did not,
    // while the cap is the exit a caller meets FIRST and the one that ends the request. It is the
    // `cap-reached` text, so the one rendering of that outcome is the one rendering
    // (`write-gate.ts`'s `renderRefusal`), and it is added next to the union rather than in place
    // of anything, so `WP-40.5` keeps what it reads today.
    expect(await controller.feedback(DRAFT_ID, { chain: CHAIN }, TOKEN)).toEqual({
      kind: 'capped',
      draft: capped,
      cap: 10,
      message: renderRefusal({ kind: 'cap-reached', rounds: 10 }),
    })
  })

  // The same exit on the DRAFT route, because the round budget of `UC-KNOW-30` is one counter spent
  // by every draft after the first: while only `feedback` spent a round, a caller could revise a
  // chain for ever by asking this route for the next draft, and the cap then belonged to whichever
  // route the caller chose (`write-gate.service.ts`'s `draft`).
  //
  // What this case pins is the pass-through and the status: the outcome the gate produced, whole and
  // as a resolved body, so that a later hand mapping `capped` onto a 409 or unwrapping the union
  // fails here. The counting itself is proved against the real store in
  // `core/kb/write/write-gate.service.spec.ts`, which is where a double could not have shown it.
  it('answers a capped chain on the draft route too, and does not unwrap the union', async () => {
    const capped = draftOf({ capped: true, rounds: 2 })
    const gate = gateDouble({
      draft: jest.fn(
        async (): Promise<DraftOutcome> => ({ kind: 'capped', draft: capped, cap: 2 }),
      ),
    })
    const { controller, audit } = harness(gate)

    expect(await controller.draft({ chain: CHAIN }, TOKEN)).toEqual({
      kind: 'capped',
      draft: capped,
      cap: 2,
      // The same sentence on this route, and the round count is the flagged draft's own: a message
      // built from a number this route invented would tell the person who spent two rounds
      // something else than the store recorded.
      message: renderRefusal({ kind: 'cap-reached', rounds: 2 }),
    })
    // `ok` in the audit, like the refused authorize above: the CALL succeeded, and what the chain
    // decided is the gate's own row to write.
    expect(audit.list()[0].outcome).toBe('ok')
  })

  // A draft whose DOC REVIEW failed is a `drafted` outcome and nothing else, which is the route's
  // half of the decision of 2026-09-10: the review runs when the draft is produced, so the caller
  // is shown a draft that has already been read, together with the verdict saying the review
  // failed (`core/kb/write/write-gate.service.ts`).
  //
  // No third kind was added to `DraftOutcome`, deliberately. `decideWrite` refuses exactly this
  // draft at authorize on the verdict it carries, so nothing slips through, and a new kind would
  // change the contract `WP-40.5` builds against without buying a guarantee.
  //
  // The REAL gate and the real workspace seam, unlike the two cases above, because a double for
  // the gate would only restate the union this test exists to hold still. What has to be shown is
  // that the reviewer really runs inside `draft` and that its refusal still comes out of the route
  // as a draft: with a double, both halves would be the fixture.
  it('answers a draft whose review was refused as a drafted outcome carrying that verdict', async () => {
    const audit = new AuditStore()
    const drafts = new InMemoryDraftStore({ newChainId: () => CHAIN })
    const governance = new GovernanceService(audit)
    governance.registerWrite(...ACTIONS)
    const auth = new AuthService()
    auth.register('tok-wang', { username: 'wang', role: 'CN Developer', side: 'CN' })
    const controller = new KbWriteController(
      auth,
      governance,
      realGate({
        drafts,
        audit,
        review: { review: async () => ({ kind: 'refused', detail: REVIEW_REFUSAL }) },
        workspaces: new OneDraftWorkspacePort(),
      }),
    )

    await controller.openChain({ wiki: WIKI }, TOKEN)
    const body = (await controller.draft({ chain: CHAIN }, TOKEN)) as DraftOutcome

    expect(body.kind).toBe('drafted')
    if (body.kind !== 'drafted') return
    expect(body.draft.review).toEqual({ kind: 'refused', detail: REVIEW_REFUSAL })
    // Two attempts were spent on it and the second one refused as well, which is what ends the
    // loop (`write-shapes.ts`'s `DOC_REVIEW_ROUND_CAP`).
    expect(body.draft.reviewRounds).toBe(2)
    // The reason travels with the draft rather than being summarised away: a caller shown a draft
    // whose review failed has to be able to say WHY it failed.
    expect(JSON.stringify(body)).toContain(REVIEW_REFUSAL)
  })
})

describe('KbWriteController, a chain or draft the store does not hold', () => {
  it('404s an unknown chain and an unknown draft', async () => {
    const unknownChain = gateDouble({
      draft: jest.fn(async () => {
        throw new UnknownChainError('no such chain')
      }),
    })
    await expect(harness(unknownChain).controller.draft({ chain: CHAIN }, TOKEN)).rejects.toThrow(
      NotFoundException,
    )

    const unknownDraft = gateDouble({
      authorize: jest.fn(async () => {
        throw new UnknownDraftError('no such draft')
      }),
    })
    await expect(
      harness(unknownDraft).controller.authorize(DRAFT_ID, { chain: CHAIN }, TOKEN),
    ).rejects.toThrow(NotFoundException)
  })

  // 404 and NOT 403, on all three routes only the opener may call. A 403 says "this exists and is
  // not yours", which hands a stranger holding a chain id the one thing the id alone does not tell
  // it: that the chain is real and somebody else's. These routes already answer 404 for a
  // `(chain, id)` the store does not hold, so answering a foreign chain with the same status makes
  // the two indistinguishable from outside.
  it.each(OPENER_ONLY)(
    '404s a foreign chain on the %s route, and never 403s it',
    async (_name, call) => {
      const foreign = () => {
        throw new ForeignChainError('a chain belongs to the party that opened it')
      }
      const gate = gateDouble({
        draft: jest.fn(foreign),
        feedback: jest.fn(foreign),
        dispose: jest.fn(foreign),
      })
      const { controller } = harness(gate)

      const err = await Promise.resolve(call(controller)).catch((e: unknown) => e)

      expect(err).toBeInstanceOf(NotFoundException)
      expect(err).not.toBeInstanceOf(ForbiddenException)
      // The sentence names no party either, which is the service's rule rather than this route's: a
      // 404 whose body said who holds the chain would give back what the status code withheld.
      expect((err as Error).message).not.toContain('wang')
    },
  )

  // The route half of the 2026-09-18 ruling, and it is written against the real gate because what
  // is being proved is a hole rather than a shape. MEASURED on 2026-09-17 against the running
  // deployment: a second authenticated person received a valid single-use grant for another
  // person's draft over this very route, HTTP 200 and `kind: authorized`. The draft here is FREE,
  // like the measured one, so no confirmation is asked for at all and nothing but this check stands
  // between a stranger and a grant.
  it('404s a caller the chain was not opened for, on authorize and on confirm, and still serves the person who asked', async () => {
    const audit = new AuditStore()
    const drafts = new InMemoryDraftStore({ newChainId: () => CHAIN })
    // A page-lane chain: the service actor opens it, and it is opened FOR a person. That is the
    // arrangement the measurement was taken in, and the reason "not the opener" was satisfied by
    // every human on the deployment.
    await drafts.openChain(WIKI, 'documentation-agent', undefined, 'chen')
    await drafts.put(draftOf())
    const governance = new GovernanceService(audit)
    governance.registerWrite(...ACTIONS)
    const auth = new AuthService()
    auth.register('tok-wang', { username: 'wang', role: 'CN Developer', side: 'CN' })
    auth.register('tok-chen', { username: 'chen', role: 'DE Developer', side: 'DE' })
    const controller = new KbWriteController(auth, governance, realGate({ drafts, audit }))

    const refused = await controller
      .authorize(DRAFT_ID, { chain: CHAIN }, TOKEN)
      .catch((e: unknown) => e)

    expect(refused).toBeInstanceOf(NotFoundException)
    // 404 and not 403, for this route as for the three above: a 403 would tell a stranger holding a
    // chain id that the chain is real and that somebody else is behind it, which is the one thing
    // it would need to start guessing a name for `confirmedBy`.
    expect(refused).not.toBeInstanceOf(ForbiddenException)
    expect((refused as Error).message).not.toContain('chen')
    expect((refused as Error).message).not.toContain('wang')

    // The person who asked is served, so this is the rule and not a route that stopped working.
    const mine = (await controller.authorize(DRAFT_ID, { chain: CHAIN }, 'Bearer tok-chen')) as {
      kind: string
      grant?: string
    }
    expect(mine.kind).toBe('authorized')

    // And the second door: the grant the requester was minted is worth nothing in another caller's
    // hands, because a grant travels in a response, a front end and a transcript.
    const leaked = await controller
      .confirm(DRAFT_ID, { chain: CHAIN, grant: mine.grant }, TOKEN)
      .catch((e: unknown) => e)
    expect(leaked).toBeInstanceOf(NotFoundException)

    const written = (await controller.confirm(
      DRAFT_ID,
      { chain: CHAIN, grant: mine.grant },
      'Bearer tok-chen',
    )) as { kind: string }
    expect(written.kind).toBe('written')
  })

  // THE PROPERTY THE STATUS CODE CANNOT SEE. All four already answered 404, and the second live run
  // measured that their BODIES told a caller which of the four it was: the authorize and confirm
  // routes answered "A chain opened for another party is authorized and confirmed by that party and
  // by nobody else", `refresh` answered "A chain is refreshed by the party that opened it or by the
  // party it was opened for, and this call is from neither", `dispose` answered "A chain belongs to
  // the party that opened it", and an invented id answered "No chain ... was opened". So a stranger
  // holding a chain id learned that the chain is real AND which relationship to it they lacked,
  // which is whether it records a requester at all. That is the oracle 404-over-403 was chosen to
  // withhold, and three different foreign sentences give back more of it than a 403 would have.
  //
  // One route and one caller for all four, because what has to hold is that THIS caller, on THIS
  // route, cannot tell them apart. Byte for byte: a paraphrase is how the leak comes back.
  it('answers one byte-identical body for every member of the 404 family', async () => {
    const family: Error[] = [
      new UnknownChainError('No chain "chain-1" was opened, so there is nothing to draft in it.'),
      new UnknownDraftError('The chain "chain-1" holds no draft "draft-1".'),
      new ForeignChainError(
        'A chain opened for another party is authorized and confirmed by that party and by nobody ' +
          'else.',
      ),
      new ForeignChainError('A chain belongs to the party that opened it.'),
    ]

    const bodies: string[] = []
    for (const err of family) {
      const gate = gateDouble({
        authorize: jest.fn(async () => {
          throw err
        }),
      })
      const { controller } = harness(gate)

      const thrown: unknown = await controller
        .authorize(DRAFT_ID, { chain: CHAIN }, TOKEN)
        .catch((e: unknown) => e)

      expect(thrown).toBeInstanceOf(NotFoundException)
      expect((thrown as Error).message).not.toContain(err.message)
      bodies.push((thrown as Error).message)
    }

    expect(new Set(bodies).size).toBe(1)
    // The one body still names what the caller can do, which is the same thing in all four cases
    // and is therefore free to say.
    expect(bodies[0]).toContain('POST /api/kb/write/chains')
  })

  // THE HALF THAT MUST NOT BE LOST WITH IT. The body says one thing for four facts; the audit row
  // keeps the difference, and it keeps it because the mapping runs OUTSIDE `govern` now. With the
  // mapping inside, the row was built from the HTTP exception and the constant above would have
  // overwritten the only durable record of which refusal it was.
  it('keeps in the audit row the difference it withholds from the body', async () => {
    const foreign =
      'A chain is refreshed by the party that opened it or by the party it was opened for.'
    const gate = gateDouble({
      refresh: jest.fn(async () => {
        throw new ForeignChainError(foreign)
      }),
    })
    const { controller, audit } = harness(gate)

    await controller.refresh(CHAIN, TOKEN).catch(() => undefined)

    const row = audit.list().at(-1)
    expect(row?.outcome).toBe('error')
    expect(row?.detail).toMatchObject({ message: foreign, errorClass: 'ForeignChainError' })
  })

  // 410 and not 404, because the two have different remedies: a 404 sends the caller to check an id
  // that is correct, while a chain whose workspace this process no longer holds has to be started
  // again (`write-gate.service.ts`'s `WorkspaceGoneError`).
  it('410s a chain whose workspace is gone', async () => {
    const gone = gateDouble({
      draft: jest.fn(async () => {
        throw new WorkspaceGoneError('the workspace is gone')
      }),
    })
    await expect(harness(gone).controller.draft({ chain: CHAIN }, TOKEN)).rejects.toThrow(
      GoneException,
    )
  })

  it('lets any other failure through as itself rather than dressing it up as a caller error', async () => {
    const broken = gateDouble({
      draft: jest.fn(async () => {
        throw new Error('git exploded')
      }),
    })
    await expect(harness(broken).controller.draft({ chain: CHAIN }, TOKEN)).rejects.toThrow(
      'git exploded',
    )
  })
})

// The three ways a workspace can hold something that is not a draft. They come out of the pure
// half of the package (`core/kb/write/draft.ts` and `diff.ts`) rather than out of the gate, which
// is why nothing here had mapped them: they are not gate verdicts and not store lookups.
const NOT_A_DRAFT: [string, Error][] = [
  [
    'a tree with no change in it',
    new EmptyDraftError(
      'A draft with an empty patch changes nothing, so there is nothing to review.',
    ),
  ],
  [
    'a patch the parser cannot account for',
    new MalformedPatchError('Unexpected line inside a hunk: +++ nonsense'),
  ],
  [
    'a diff whose page the material does not carry',
    new DraftMaterialError('The diff writes "memory.md" but the material carries no page for it.'),
  ],
]

describe('KbWriteController, a workspace holding something that is not a draft', () => {
  // 400 and not 500. THE HOLE THIS CLOSES: none of the three was mapped, so the commonest mistake
  // an authoring agent makes, changing nothing in the tree, reached the caller as an "Internal
  // server error" with the sentence explaining it dropped. Nothing is broken in that case: the
  // request describes a workspace state the CALLER controls and can correct by editing the tree
  // and asking again.
  //
  // 400 and not 409 either. A 409 says two parties disagree about the state of a resource on this
  // server, while here there is no conflict at all: the material this caller's own workspace holds
  // is not a draft, and no other party is involved in it.
  it.each(NOT_A_DRAFT)('400s %s, and carries the reason', async (_name, err) => {
    const gate = gateDouble({
      draft: jest.fn(async () => {
        throw err
      }),
    })

    const caught = await harness(gate)
      .controller.draft({ chain: CHAIN }, TOKEN)
      .catch((e: unknown) => e)

    expect(caught).toBeInstanceOf(BadRequestException)
    // The message travels, which is the whole difference from the 500 this used to be: it names
    // what about the tree is not a draft, and it names no path of this server and no value of the
    // request.
    expect((caught as Error).message).toBe(err.message)
  })

  it('400s the same material on the feedback route, which produces the next draft the same way', async () => {
    // `feedback` delegates to `draft` (`core/kb/write/write-gate.service.ts`), so the same three
    // errors come out of it, and a mapping that held for one route only would answer 500 for the
    // route a caller reaches these errors from most.
    const gate = gateDouble({
      feedback: jest.fn(async () => {
        throw new EmptyDraftError('A draft with an empty patch changes nothing.')
      }),
    })

    await expect(
      harness(gate).controller.feedback(DRAFT_ID, { chain: CHAIN }, TOKEN),
    ).rejects.toThrow(BadRequestException)
  })
})

describe('KbWriteController, the grant never leaves the request that carried it', () => {
  // Plan decision 3: the receipt in the commit message is public, so the grant itself must never be
  // written down after it is handed out. A log line, an exception message and an audit row are all
  // read by people who are not the caller.
  it('writes the grant into no log line, no message and no audit row', async () => {
    const spies = [
      jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined),
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined),
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined),
      jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined),
    ]
    try {
      const refusal = { kind: 'no-grant' } as const
      const gate = gateDouble({
        confirm: jest.fn(async (): Promise<ConfirmOutcome> => ({ kind: 'refused', refusal })),
      })
      const { controller, audit } = harness(gate)

      await controller.confirm(DRAFT_ID, { chain: CHAIN, grant: GRANT }, TOKEN)

      for (const spy of spies) {
        for (const call of spy.mock.calls) {
          expect(JSON.stringify(call)).not.toContain(GRANT)
        }
      }
      expect(JSON.stringify(audit.list())).not.toContain(GRANT)
    } finally {
      for (const spy of spies) {
        spy.mockRestore()
      }
    }
  })

  it('keeps the grant out of the failure text when the write throws', async () => {
    const gate = gateDouble({
      confirm: jest.fn(async () => {
        throw new Error('the wiki could not be reached')
      }),
    })
    const { controller, audit } = harness(gate)
    const err = await controller
      .confirm(DRAFT_ID, { chain: CHAIN, grant: GRANT }, TOKEN)
      .catch((e: unknown) => e as Error)
    expect((err as Error).message).not.toContain(GRANT)
    expect(JSON.stringify(audit.list())).not.toContain(GRANT)
  })
})

describe('KbWriteController, person decisions are closed to an agent', () => {
  it('confirm refuses an agent identity with an audited 403', () => {
    expectHumanOnly(KbWriteController, 'confirm', 'kb.write.confirm')
  })
})
