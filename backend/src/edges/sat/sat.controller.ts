import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  ServiceUnavailableException,
} from '@nestjs/common'
import type { Pool } from 'pg'
import { z } from 'zod'
import { PG_POOL } from '../../core/db/database.module'
import { Access } from '../../core/governance/access.decorator'
import type { AuthedRequest } from '../../core/governance/auth.guard'
import { parseBody } from '../../core/http/zod-validation.pipe'
import { AdvisorService } from './advisor.service'
import { DocSessionService } from './doc-session.service'
import { RecordingService } from './recording.service'

// SAT's own routes: the Admin switch page, advisor requests and decisions, doc sessions, Run
// recordings. The principal is always the server-side session identity, never a body field.
// Switch changes and suggestion decisions are human actions: POST /api/actions (HAC binds SAT_SWITCHES /
// SAT_ADVISOR and writes the action_record).

const who = (req: AuthedRequest): string => {
  if (!req.identity) throw new BadRequestException('no session')
  return `user:${req.identity.username}`
}

@Controller('sat')
export class SatController {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly advisor: AdvisorService,
    private readonly docs: DocSessionService,
    private readonly recordings: RecordingService,
  ) {}

  @Get('switches')
  async listSwitches() {
    const { rows } = await this.pool.query(
      `select service, manual_on, shed, shed_cause, changed_by, changed_at, reason from sat_switch order by service`,
    )
    return rows
  }

  @Post('advisor/investigations')
  @Access('authenticated')
  async investigate(@Body() body: unknown, @Req() req: AuthedRequest) {
    const b = parseBody(z.object({ ticket: z.string().trim().min(1) }), body)
    const r = await this.advisor.investigate(b.ticket, who(req))
    if (r.kind === 'refused') throw new ServiceUnavailableException({ refused: r.why })
    return r
  }

  @Get('advisor/suggestions')
  async suggestions(@Query('ticket') ticket?: string) {
    if (!ticket) throw new BadRequestException('ticket is required')
    const { rows } = await this.pool.query(
      `select id, ticket_ref, state, text, provenance, why, decided_by, decided_at, version, created_at
         from advisor_suggestion where ticket_ref = $1 and state <> 'rejected' order by created_at desc`,
      [ticket],
    )
    return rows
  }

  @Post('doc-sessions')
  @Access('authenticated')
  async startDoc(@Body() body: unknown, @Req() req: AuthedRequest) {
    const b = parseBody(
      z.object({ page: z.string().trim().min(3), intent: z.string().trim().min(1) }),
      body,
    )
    const r = await this.docs.start({ page: b.page, intent: b.intent, by: who(req) })
    if ('kind' in r) throw new ServiceUnavailableException({ unavailable: r.why })
    return r
  }

  @Get('doc-sessions/:id')
  async docSession(@Param('id') id: string) {
    const { rows } = await this.pool.query(
      `select id, page, state, outcome, why, turns, created_at, ended_at from doc_session where id = $1`,
      [id],
    )
    if (!rows[0]) throw new NotFoundException()
    return rows[0]
  }

  @Post('recordings/:runId')
  @Access('admin', 'a Run recording exports every record of the Run')
  async record(@Param('runId') runId: string) {
    const r = await this.recordings.exportRun(runId)
    if (r.kind === 'refused') {
      if (r.why === 'not-found') throw new NotFoundException(`run ${runId}`)
      throw new ServiceUnavailableException({ refused: r.why })
    }
    return { artifactId: r.artifactId, recording: r.recording }
  }
}
