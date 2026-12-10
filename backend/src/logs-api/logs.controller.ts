import {
  BadGatewayException,
  Controller,
  ForbiddenException,
  GatewayTimeoutException,
  Get,
  Headers,
  HttpCode,
  Inject,
  Logger,
  NotFoundException,
  Post,
  Body,
  Query,
  UseGuards,
} from '@nestjs/common'
import { z } from 'zod'
import { AuthAccountStore } from '../core/governance/auth-account.store'
import { AuthService } from '../core/governance/auth.service'
import { ADMIN_ROLE } from '../core/governance/demo-accounts'
import { parseBody } from '../core/http/zod-validation.pipe'
import { loggingConfig, type LogLevel } from '../core/logging/logging.config'
import { userRef } from '../core/logging/user-ref'
import { decodeCursor, encodeCursor, toNs } from './log-time'
import { ClientReportBody, logClientReport } from './client-report'
import { ClientReportThrottleGuard } from './client-report-throttle.guard'
import { buildLogsQuery } from './logsql'
import { VictoriaLogsClient, VictoriaLogsTimeoutError } from './victorialogs.client'
import { Access } from '../core/governance/access.decorator'

export const VICTORIALOGS_CLIENT = Symbol('VICTORIALOGS_CLIENT')

const DAY_MS = 86_400_000
const LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace'] as const
const text = z.string().trim().min(1).max(500)
const iso = z.string().refine((v) => !Number.isNaN(Date.parse(v)), 'must be an ISO time')

const FilterSchema = z
  .object({
    from: iso,
    to: iso,
    levels: z
      .string()
      .transform((v) => v.split(',').filter(Boolean))
      .pipe(z.array(z.enum(LEVELS)))
      .optional(),
    context: text.optional(),
    reqId: text.optional(),
    runId: text.optional(),
    username: text.optional(),
    text: text.optional(),
  })
  .superRefine((q, ctx) => {
    const span = Date.parse(q.to) - Date.parse(q.from)
    if (span <= 0) ctx.addIssue({ code: 'custom', path: ['to'], message: 'must be after from' })
    else if (span > 7 * DAY_MS)
      ctx.addIssue({ code: 'custom', path: ['to'], message: 'range is at most 7 days' })
  })

const QuerySchema = FilterSchema.safeExtend({
  limit: z.coerce.number().int().min(1).max(500).default(100),
  // Opaque to the client; see log-time.ts.
  cursor: z
    .string()
    .max(100)
    .transform((v, ctx) => {
      const c = decodeCursor(v)
      if (!c) ctx.addIssue({ code: 'custom', message: 'is not a cursor from a previous page' })
      return c ?? z.NEVER
    })
    .optional(),
})

/** Smallest step that keeps the range at or under 120 buckets. */
function hitsStep(fromMs: number, toMs: number): string {
  const steps: [string, number][] = [
    ['1m', 60_000],
    ['5m', 300_000],
    ['15m', 900_000],
    ['1h', 3_600_000],
    ['6h', 21_600_000],
    ['1d', DAY_MS],
  ]
  return (steps.find(([, ms]) => (toMs - fromMs) / ms <= 120) ?? steps.at(-1)!)[0]
}

// Admin-only read face over VictoriaLogs. Off-mode answers 404 per handler (not by dropping the
// routes) so the route census stays the same in both modes. `POST client` is the one write route:
// any signed-in user's browser reports into the backend logs.
@Controller('logs')
export class LogsController {
  private readonly logger = new Logger(LogsController.name)

  constructor(
    private readonly auth: AuthService,
    private readonly accounts: AuthAccountStore,
    @Inject(VICTORIALOGS_CLIENT) private readonly client: VictoriaLogsClient | null,
  ) {}

  private admin(authorization?: string): VictoriaLogsClient {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    if (!this.client) throw new NotFoundException('Log system is off')
    if (identity.role !== ADMIN_ROLE) throw new ForbiddenException('Admin role required')
    return this.client
  }

  @Get('status')
  status(@Headers('authorization') authorization?: string) {
    this.auth.authenticate(AuthService.bearer(authorization))
    return { enabled: this.client !== null }
  }

  @Access('authenticated')
  @Post('client')
  @HttpCode(204)
  @UseGuards(ClientReportThrottleGuard)
  report(
    @Body() body: unknown,
    @Headers('authorization') authorization?: string,
    @Headers('user-agent') userAgent?: string,
  ): void {
    this.auth.authenticate(AuthService.bearer(authorization))
    if (!this.client) throw new NotFoundException('Log system is off')
    for (const report of parseBody(ClientReportBody, body).reports) {
      logClientReport(this.logger, report, userAgent?.slice(0, 500))
    }
  }

  @Get('users')
  async users(@Headers('authorization') authorization?: string) {
    this.admin(authorization)
    return (await this.accounts.listAccounts()).map((a) => ({ username: a.username, name: a.name }))
  }

  @Get('query')
  async query(@Query() query: unknown, @Headers('authorization') authorization?: string) {
    const client = this.admin(authorization)
    const q = parseBody(QuerySchema, query)
    const rows = await upstream(() =>
      client.query(this.logsql(q), q.limit + 1, q.cursor?.end, q.cursor?.offset),
    )
    const page = rows.slice(0, q.limit)
    const names = await this.refs()
    return { lines: page.map((r) => toLine(r, names)), nextCursor: nextCursor(rows, q) }
  }

  @Get('hits')
  async hits(@Query() query: unknown, @Headers('authorization') authorization?: string) {
    const client = this.admin(authorization)
    const q = parseBody(FilterSchema, query)
    const from = new Date(q.from)
    const to = new Date(q.to)
    const buckets = await upstream(() =>
      client.hits(this.logsql(q), from.toISOString(), to.toISOString(), hitsStep(+from, +to)),
    )
    return { buckets }
  }

  private logsql(q: z.infer<typeof FilterSchema>): string {
    const { username, ...rest } = q
    return buildLogsQuery({
      ...rest,
      from: new Date(q.from).toISOString(),
      to: new Date(q.to).toISOString(),
      levels: q.levels as LogLevel[] | undefined,
      userRef: username ? userRef(username) : undefined,
    })
  }

  private async refs(): Promise<Map<string, string>> {
    return new Map(
      (await this.accounts.listAccounts()).map((a) => [userRef(a.username), a.username]),
    )
  }
}

/** VictoriaLogs failures are the gateway's problem, not an opaque 500. */
async function upstream<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call()
  } catch (err) {
    const message = (err as Error).message
    if (err instanceof VictoriaLogsTimeoutError) throw new GatewayTimeoutException(message)
    throw new BadGatewayException(
      message.startsWith('VictoriaLogs') ? message : `VictoriaLogs: ${message}`,
    )
  }
}

/** The boundary is the oldest time shown; `count` is how many shown lines (all pages) carry it. */
function nextCursor(
  rows: Record<string, unknown>[],
  q: { limit: number; cursor?: { boundaryNs: bigint; offset: number } },
): string | null {
  if (rows.length <= q.limit) return null
  const page = rows.slice(0, q.limit)
  const boundary = toNs(String(page.at(-1)!._time))
  if (boundary === null) return null
  const onPage = page.filter((r) => toNs(String(r._time)) === boundary).length
  const earlier = q.cursor?.boundaryNs === boundary ? q.cursor.offset : 0
  return encodeCursor(boundary, onPage + earlier)
}

function toLine(r: Record<string, unknown>, names: Map<string, string>) {
  const str = (k: string) => (typeof r[k] === 'string' ? (r[k] as string) : undefined)
  const ref = str('userRef')
  return {
    time: String(r._time),
    level: (str('level') ?? 'info') as LogLevel,
    context: str('context'),
    msg: str('_msg') ?? '',
    // A browser report belongs to the failed request it reports, not to its own POST.
    reqId: (str('source') === 'client' && str('client.requestId')) || str('reqId'),
    runId: str('runId'),
    user: ref ? (names.get(ref) ?? ref) : undefined,
    raw: r,
  }
}

/** Resolved once per process; null when the switch is off. */
export function victoriaLogsClient(): VictoriaLogsClient | null {
  const config = loggingConfig()
  return config.enabled ? new VictoriaLogsClient(config.victoriaLogsUrl) : null
}
