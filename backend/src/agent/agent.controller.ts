import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
} from '@nestjs/common'
import { z } from 'zod'
import { AuthService } from '../core/governance/auth.service'
import { ADMIN_ROLE } from '../core/governance/demo-accounts'
import type { Identity } from '../core/governance/identity'
import { AgentCatalog } from './agent-catalog'
import { AgentExecutor } from './agent-executor.service'
import { parseBody } from '../core/http/zod-validation.pipe'
import type { RunRecord } from './agent-shape'
import { CAPABILITIES, PROMPT_REFS } from './agent-shape'
import { BindingStore } from './binding.store'
import { RunStore } from './run.store'
import { Access } from '../core/governance/access.decorator'

// The request shapes, checked at the boundary: the app has no global ValidationPipe, so without this
// an unknown capability, a non-array `skills` or a non-object body reached the store and the
// executor as whatever JSON arrived (a garbage binding, a string spread into characters, a 500).
const CapabilitySchema = z.enum(CAPABILITIES)
const AgentIdSchema = z.string().trim().min(1)
const PromptRefSchema = z.enum(PROMPT_REFS)
const SkillsSchema = z.array(z.string().trim().min(1))

const SetBindingBodySchema = z.object({
  agentId: AgentIdSchema,
  promptRef: PromptRefSchema,
  skills: SkillsSchema.optional(),
  localOnly: z.boolean().optional(),
})

// Start-a-run request body. Identity is NOT taken from the client — it is resolved from the token, so
// attribution cannot be forged (DESIGN-0014-A; same posture as the gateway controller). Override
// fields may be blank: `resolveBinding` treats a blank one as absent and falls back to the default.
const StartRunBodySchema = z.object({
  capability: CapabilitySchema,
  override: z
    .object({
      agentId: z.string().optional(),
      promptRef: z.union([PromptRefSchema, z.literal('')]).optional(),
      skills: SkillsSchema.optional(),
    })
    .optional(),
  input: z.record(z.string(), z.unknown()).optional(),
  sensitiveHint: z.boolean().optional(),
})

// `?localOnly=` restricts the catalog to local agents, so any common spelling of "yes" has to count:
// an exact `=== 'true'` read `True` or `1` as "no" and offered cloud agents.
function isTruthyFlag(value: string | undefined): boolean {
  return /^(true|1|yes)$/i.test(value?.trim() ?? '')
}

// The agent feature's REST surface (DESIGN-0015 §Backend `apps/agent`). Every route authenticates at
// the front of the governance envelope (a valid token → the authoritative principal); an
// unauthenticated client is rejected before any work. Live status is polled here via `GET /runs(/:id)`
// — the SSE/WebSocket transport in the design is deferred behind this read seam.
@Controller('agent')
export class AgentController {
  constructor(
    private readonly auth: AuthService,
    private readonly catalog: AgentCatalog,
    private readonly bindings: BindingStore,
    private readonly runs: RunStore,
    private readonly executor: AgentExecutor,
  ) {}

  // The selectable capabilities (task types) a binding can target.
  @Get('capabilities')
  capabilities(@Headers('authorization') authorization?: string) {
    this.auth.authenticate(AuthService.bearer(authorization))
    return CAPABILITIES
  }

  // The agent catalog (REQ-0020 registry). `localOnly=true` restricts to local agents (sensitive task).
  @Get('agents')
  agents(@Query('localOnly') localOnly?: string, @Headers('authorization') authorization?: string) {
    this.auth.authenticate(AuthService.bearer(authorization))
    return this.catalog.list(isTruthyFlag(localOnly))
  }

  // The back-office default bindings.
  @Get('bindings')
  listBindings(@Headers('authorization') authorization?: string) {
    this.auth.authenticate(AuthService.bearer(authorization))
    return this.bindings.list()
  }

  // Upsert a default binding (back office). Admin only: this write changes the org-wide default
  // agent/prompt/locality that every subsequent run resolves against, so it is a privileged write
  // and not merely an authenticated one. The acting principal is recorded as provenance.
  @Access('admin')
  @Put('bindings/:capability')
  setBinding(
    @Param('capability') capabilityParam: string,
    @Body() rawBody: unknown,
    @Headers('authorization') authorization?: string,
  ) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    const capability = parseBody(CapabilitySchema, capabilityParam)
    const body = parseBody(SetBindingBodySchema, rawBody)
    // A binding to an agent the registry does not know would only fail later, at every run.
    if (!this.catalog.resolve(body.agentId)) {
      throw new BadRequestException(`agentId: unknown agent "${body.agentId}"`)
    }
    return this.bindings.set({
      capability,
      agentId: body.agentId,
      promptRef: body.promptRef,
      skills: body.skills ?? [],
      localOnly: body.localOnly ?? false,
      updatedAt: new Date().toISOString(),
      updatedBy: identity.username,
    })
  }

  // Start a run (queued); returns the run record immediately. Status is then polled via GET /runs/:id.
  @Access('authenticated')
  @Post('runs')
  startRun(@Body() rawBody: unknown, @Headers('authorization') authorization?: string) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    const body = parseBody(StartRunBodySchema, rawBody)
    return this.executor.start({
      capability: body.capability,
      identity,
      override: body.override,
      input: body.input,
      sensitiveHint: body.sensitiveHint,
    })
  }

  // The live Home AI Agents list (newest first), scoped to the caller. A run carries the input the
  // principal supplied and the agent's own output (`resultRef`), so this read is scoped the same way
  // `projects.controller.ts`'s list and the activity BFF are: the Admin role sees every run,
  // everyone else only the ones they started.
  @Get('runs')
  listRuns(@Headers('authorization') authorization?: string) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    return this.runs.list().filter((run) => this.mayRead(run, identity))
  }

  // One run's live status (polled for queued→running→done|error|escalated).
  @Get('runs/:id')
  getRun(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    const run = this.runs.get(id)
    // Somebody else's run answers exactly as an id that never existed. A 403 here would confirm
    // that the run exists and who it belongs to, which is the same leak `terminal.service.ts`
    // closes by returning `undefined` for a foreign session id rather than refusing it.
    if (!run || !this.mayRead(run, identity)) {
      throw new NotFoundException(`Unknown run: ${id}`)
    }
    return run
  }

  private isAdmin(identity: Identity): boolean {
    return identity.role === ADMIN_ROLE
  }

  // One rule behind both read routes, so the list and the single-run read cannot drift apart about
  // whose run a caller may see.
  private mayRead(run: RunRecord, identity: Identity): boolean {
    return this.isAdmin(identity) || run.startedBy === identity.username
  }
}
