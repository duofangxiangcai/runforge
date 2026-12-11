import {
  Body,
  Controller,
  Get,
  Headers,
  HttpException,
  Inject,
  Optional,
  Post,
  Query,
  Req,
} from '@nestjs/common'
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { z } from 'zod'
import { PG_POOL } from '../core/db/database.module'
import { Access } from '../core/governance/access.decorator'
import type { AuthedRequest } from '../core/governance/auth.guard'
import { parseBody } from '../core/http/zod-validation.pipe'
import { principalOf } from '../engine/hac/hac.controller'
import { httpStatusOf } from '../engine/hac/hac.types'
import { HumanActionsService } from '../engine/hac/human-actions.service'
import { PH_PORTS, type PortHandles } from '../visit/ph'
import type { ConfigRepoReadView } from '../packs/pkt/lib/ports'
import { readBinding } from '../packs/pkt/sources'

const WORKFLOW = 'toolchain'

const StartBody = z.object({
  subjectRepo: z.string().trim().min(1),
  ref: z.string().trim().min(1).optional(),
  request: z
    .object({
      stack: z.string().optional(),
      baseImage: z.string().optional(),
      versions: z.record(z.string(), z.string()).optional(),
      packages: z.array(z.string()).optional(),
      note: z.string().optional(),
    })
    .optional(),
})
const LookupQuery = z.object({ subjectRepo: z.string().trim().min(1) })

interface RunRow {
  id: string
  station: string
  state: string
}

// The toolchain page's two routes (old workflow/toolchain/toolchain-run.controller.ts), restored on the
// new model: a start is the HAC `start` action (admit, record, ENG.createRun), never a side door; the
// lookup reads the run table and the repository's runtime binding (configRepo.read). The run id is a
// uuid now; `jobRunId` carries it for the page until P5 renames the field.
@Controller('workflow')
export class ToolchainRunsController {
  constructor(
    private readonly actions: HumanActionsService,
    @Inject(PG_POOL) private readonly pool: Pool,
    @Optional() @Inject(PH_PORTS) private readonly ports: PortHandles | null,
  ) {}

  @Post('toolchain-runs')
  @Access(
    'service-checked',
    'HAC admit pipeline (start.accountRoles, start.admit pkt/rule/repo-without-binding) decides and records',
  )
  async start(
    @Req() req: AuthedRequest,
    @Body() body: unknown,
    @Headers('idempotency-key') idemKey?: string,
  ) {
    const who = principalOf(req.identity)
    const valid = parseBody(StartBody, body)
    // One active toolchain Run per repository (old starter dedupe): the existing one is the answer.
    const active = await this.newest(valid.subjectRepo, true)
    if (active) return { runId: active.id, jobRunId: active.id, created: false }
    const request =
      valid.request && Object.keys(valid.request).length
        ? `\nrequest: ${JSON.stringify(valid.request)}`
        : ''
    const out = await this.actions.act(
      {
        action: 'start',
        target: { start: { workflow: WORKFLOW, repo: valid.subjectRepo } },
        reason: `toolchain for ${valid.subjectRepo}${valid.ref ? `@${valid.ref}` : ''}${request}`,
      },
      who,
      idemKey && /^[A-Za-z0-9-]{8,100}$/.test(idemKey) ? idemKey : randomUUID(),
    )
    if (out.result !== 'applied') throw new HttpException(out, httpStatusOf(out))
    const move = out.move as { kind?: string; runId?: string }
    return { runId: move.runId, jobRunId: move.runId, created: move.kind === 'created' }
  }

  @Get('toolchain-runs')
  @Access('authenticated')
  async lookup(@Query() query: unknown) {
    const { subjectRepo } = parseBody(LookupQuery, query)
    const last = await this.newest(subjectRepo, false)
    return {
      run: last
        ? {
            runId: last.id,
            jobRunId: last.id,
            station: last.station,
            state: last.state,
            ended: last.state === 'done' || last.state === 'cancelled',
          }
        : null,
      binding: await this.binding(subjectRepo),
    }
  }

  private async newest(repo: string, activeOnly: boolean): Promise<RunRow | null> {
    const { rows } = await this.pool.query<RunRow>(
      `select id, station, state from run
        where workflow_name = $1 and lower(repo) = lower($2) ${activeOnly ? `and state in ('active','held')` : ''}
        order by created_at desc limit 1`,
      [WORKFLOW, repo],
    )
    return rows[0] ?? null
  }

  // The repository's runtime binding view: the binding, null when it has none, or why it is unreadable.
  private async binding(repo: string) {
    const port = this.ports?.['configRepo.read'] as ConfigRepoReadView | undefined
    if (!port) return { unreadable: 'configRepo.read is not bound' }
    const r = await readBinding(port, repo, { correlation: {} })
    return r && 'result' in r
      ? { unreadable: r.result.kind === 'failed' ? r.result.detail.message : r.result.kind }
      : r
  }
}
