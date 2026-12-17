import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpException,
  InternalServerErrorException,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  Res,
  StreamableFile,
} from '@nestjs/common'
import type { Response } from 'express'
import { z } from 'zod'
import { Access } from '../../core/governance/access.decorator'
import type { AuthedRequest } from '../../core/governance/auth.guard'
import { sessionInvalid } from '../../core/governance/auth.service'
import { actorKindOf, type Identity } from '../../core/governance/identity'
import { parseBody, queryParam } from '../../core/http/zod-validation.pipe'
import { HacViews } from './hac.views'
import {
  HUMAN_ACTION_NAMES,
  httpStatusOf,
  type AccountRole,
  type ActionRequest,
  type ServerPrincipal,
} from './hac.types'
import { HumanActionsService } from './human-actions.service'

const id = z.string().min(1).max(200)
const uuid = z.string().uuid()
const reopen = z.strictObject({
  artifacts: z.array(id).optional(),
  units: z.enum(['faulted', 'all']).optional(),
})
const target = z.union([
  z.strictObject({ run: uuid, entryKey: id }),
  z.strictObject({ plan: uuid, planVersion: z.number().int() }),
  z.strictObject({ pendingItem: uuid, version: z.number().int() }),
  z.strictObject({
    ledger: z.strictObject({ station: id, name: id, key: z.string().min(1).max(500) }),
    version: z.number().int(),
  }),
  z.strictObject({ workflow: id }),
  z.strictObject({ quarantine: uuid }),
  z.strictObject({ outbox: z.number().int().positive() }),
  z.strictObject({
    start: z.strictObject({
      workflow: id,
      ticket: id.optional(),
      repo: id,
      previousRunId: uuid.optional(),
    }),
  }),
  z.strictObject({ satSwitch: id }),
  z.strictObject({ suggestion: uuid, version: z.number().int() }),
  z.strictObject({ pseudonym: z.strictObject({ ticketId: id, pseudonym: id }) }),
])
// `reason` stays a loose string: a blank reason is a recorded refusal (reasonMissing), not a 400.
const actionRequest = z.strictObject({
  action: z.enum(HUMAN_ACTION_NAMES),
  target,
  reason: z.string().max(10_000).default(''),
  answers: z.record(z.string(), z.string().max(20_000)).optional(),
  override: z.boolean().optional(),
  findingRulings: z
    .array(
      z.strictObject({
        findingRef: id,
        ruling: z.enum(['valid', 'falsePositive', 'deferred', 'waived']),
        note: z.string().max(5000).optional(),
      }),
    )
    .optional(),
  chosenArtifacts: z.array(z.strictObject({ type: id, hash: id })).optional(),
  readingTrace: z
    .array(
      z.strictObject({
        artifactHash: id,
        path: z.string().max(1000).optional(),
        seconds: z.number().nonnegative(),
      }),
    )
    .optional(),
  route: z.strictObject({ target: id, reopen: reopen.optional() }).optional(),
  targetVersion: z.number().int().positive().optional(),
  fanout: z.enum(['members', 'self']).optional(),
  assistDraftIds: z.array(uuid).optional(),
  args: z.record(z.string(), z.unknown()).optional(),
  credentialDecision: z
    .strictObject({ decision: z.enum(['allow', 'discard']), fingerprints: z.array(id) })
    .optional(),
})
const assistRequest = z.strictObject({
  gate: id.optional(),
  kind: z.enum(['translate', 'draft']),
  input: z.string().min(1).max(50_000),
})
const optText = z.string().min(1).max(200).optional()

// Session identity → AccountRoles of the WorkflowSource vocabulary.
function accountRolesOf(identity: Identity): AccountRole[] {
  if (identity.role === 'Admin') return ['Admin']
  if (identity.role === 'Operator') return ['Operator']
  if (identity.role === 'Viewer') return ['Viewer']
  if (/Developer$/.test(identity.role)) return ['Developer']
  return []
}

// HI-4: the server-side principal from the session (Identity port); commit trailers are never read.
export function principalOf(identity: Identity | undefined): ServerPrincipal {
  if (!identity) throw sessionInvalid()
  return {
    userId: identity.username,
    email: identity.email ?? '',
    accountRoles: accountRolesOf(identity),
    bot: actorKindOf(identity) !== 'person',
    active: true,
  }
}

@Controller()
export class HacController {
  constructor(
    private readonly actions: HumanActionsService,
    private readonly views: HacViews,
  ) {}

  // HAC §2.1: the one action endpoint. Who may do what is the admit pipeline's job (§5.2), which
  // records every refusal; agents and bots are refused there (signerIsBot), not by a route guard.
  @Post('actions')
  @Access(
    'service-checked',
    'HAC admit pipeline (engine/hac/admit.ts) decides and records every refusal',
  )
  async act(
    @Req() req: AuthedRequest,
    @Headers('idempotency-key') idemKey: string | undefined,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<unknown> {
    const who = principalOf(req.identity)
    if (!idemKey || !/^[A-Za-z0-9-]{8,100}$/.test(idemKey))
      throw new BadRequestException('Idempotency-Key header (uuid) is required')
    const request = parseBody(actionRequest, body) as ActionRequest
    const out = await this.actions.act(request, who, idemKey)
    res.status(httpStatusOf(out))
    return out
  }

  @Get('runs')
  @Access('authenticated')
  runs(
    @Query('state') state?: string,
    @Query('cause') cause?: string,
    @Query('workflow') workflow?: string,
    @Query('limit') limit?: string,
  ) {
    return this.views.runList({
      state: parseBody(queryParam('state', optText), state),
      cause: parseBody(queryParam('cause', optText), cause),
      workflow: parseBody(queryParam('workflow', optText), workflow),
      limit: parseBody(queryParam('limit', z.coerce.number().int().positive().optional()), limit),
    })
  }

  @Get('runs/:id')
  @Access('authenticated')
  async run(@Param('id') runId: string) {
    const id = parseBody(queryParam('id', uuid), runId)
    const page = await this.views.runPage(id)
    if (!page) throw new NotFoundException(`no Run ${runId}`)
    // HAC §5.2 check 8: what the open Hold's gate is bound to, as the page shows it; the client sends it
    // back as `args.boundTo` with a decision.
    const boundTo = await this.actions.shownBoundTo(id)
    if (boundTo && page.hold_evidence && typeof page.hold_evidence === 'object') {
      page.hold_evidence = { ...(page.hold_evidence as Record<string, unknown>), boundTo }
    }
    return page
  }

  // JDG Verdicts of the Run (Verdict / Panel audit view, PLAN §P5).
  @Get('runs/:id/verdicts')
  @Access('authenticated')
  verdicts(@Param('id') runId: string) {
    return this.views.verdicts(parseBody(queryParam('id', uuid), runId))
  }

  // VEX Journal of the Run.
  @Get('runs/:id/journal')
  @Access('authenticated')
  journal(@Param('id') runId: string) {
    return this.views.journal(parseBody(queryParam('id', uuid), runId))
  }

  // JDG gate_audit of one Attempt plus the Panel rounds and Lanes of its Visit.
  @Get('attempts/:id/gate-audit')
  @Access('authenticated')
  async gateAudit(@Param('id') attemptId: string) {
    const out = await this.views.gateAudit(parseBody(queryParam('id', uuid), attemptId))
    if (!out) throw new NotFoundException(`no Attempt ${attemptId}`)
    return out
  }

  // The Attempt's transcript Artifact (STO). It holds the agent's whole session, so Admin only, as the old
  // transcripts' rule (admin, or a person on the ticket: ticket membership has no owner in the new design).
  @Get('attempts/:id/transcript')
  @Access('admin', 'Reading a transcript requires the Admin role')
  async transcript(@Param('id') attemptId: string): Promise<StreamableFile> {
    const got = await this.views.transcript(parseBody(queryParam('id', uuid), attemptId))
    if (got.kind === 'absent')
      throw new NotFoundException(`no transcript for Attempt ${attemptId} (${got.why})`)
    if (got.kind === 'failed') throw new InternalServerErrorException(`${got.reason}: ${got.error}`)
    return new StreamableFile(got.stream, {
      type: 'application/x-ndjson',
      disposition: 'inline; filename="transcript.jsonl"',
    })
  }

  // STO Ledger entries (WFR §5.9).
  @Get('ledgers')
  @Access('authenticated')
  ledgers(
    @Query('name') name?: string,
    @Query('station') station?: string,
    @Query('state') state?: string,
  ) {
    return this.views.ledgers({
      name: parseBody(queryParam('name', optText), name),
      station: parseBody(queryParam('station', optText), station),
      state: parseBody(
        queryParam('state', z.enum(['open', 'cleared', 'promoted']).optional()),
        state,
      ),
    })
  }

  @Post('runs/:id/assist')
  @Access(
    'service-checked',
    'HumanActionsService.assist: the gate must declare assist; drafts take effect only when an action cites them (HI-9)',
  )
  async assist(@Req() req: AuthedRequest, @Param('id') runId: string, @Body() body: unknown) {
    const who = principalOf(req.identity)
    const out = await this.actions.assist(
      parseBody(queryParam('id', uuid), runId),
      parseBody(assistRequest, body),
      who,
    )
    if (!out.ok) throw new HttpException({ reason: out.reason, text: out.text }, out.status)
    return { draftId: out.draftId, text: out.text }
  }

  @Get('plans/:id')
  @Access('authenticated')
  async plan(@Param('id') planId: string) {
    const plan = await this.views.plan(parseBody(queryParam('id', uuid), planId))
    if (!plan) throw new NotFoundException(`no Plan ${planId}`)
    return plan
  }

  @Get('workflows')
  @Access('authenticated')
  workflows() {
    return this.views.workflows()
  }

  // The line definition of a workflow's active version: its stations in declaration order, their
  // roles and the transitions between them. Read-only, for the pipeline page's flow; a name with no
  // active version is a 404.
  @Get('workflows/:name/definition')
  @Access('authenticated')
  async definition(@Param('name') name: string) {
    const workflow = parseBody(id, name)
    const out = await this.views.definition(workflow)
    if (!out) throw new NotFoundException(`no active version of workflow ${workflow}`)
    return out
  }

  @Get('pending-items')
  @Access('authenticated')
  pendingItems(@Query('station') station?: string, @Query('state') state?: string) {
    return this.views.pendingItems({
      station: parseBody(queryParam('station', optText), station),
      state: parseBody(queryParam('state', optText), state),
    })
  }

  @Get('board')
  @Access('authenticated')
  board() {
    return this.views.board()
  }

  @Get('health-alerts')
  @Access('authenticated')
  healthAlerts() {
    return this.views.healthAlerts()
  }
}
