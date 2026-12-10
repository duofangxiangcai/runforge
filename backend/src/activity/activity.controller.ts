import {
  BadRequestException,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  NotFoundException,
  Param,
  Query,
} from '@nestjs/common'
import { AuditStore } from '../core/audit/audit.store'
import { AuthService } from '../core/governance/auth.service'
import { GovernanceService } from '../core/governance/governance.service'
import type { Identity } from '../core/governance/identity'
import type { AuditAxis, AuditOutcome } from '../core/audit/audit.store'
import {
  buildTrace,
  canViewAllActivity,
  defaultFrom,
  queryRecords,
  scopeQuery,
  scopeRecords,
  toRecord,
  type ActivityQuery,
} from './activity'

// The Activity / Audit **BFF** (DESIGN-0021 §Backend — `apps/audit`). A read-only window onto the one
// governance-emitted audit log (DESIGN-0014-A): a paged/filtered/time-bounded timeline, a
// `correlationId` trace, and a single-record detail. Every request authenticates at the front of the
// governance envelope, is **role-scoped server-side** (a lead/AI-Ops role sees all; others see only
// their own activity — defence in depth, not a `v-if`), and each read rides `GovernanceService.govern()`
// so it itself produces one audit entry. No write/delete path.
@Controller('activity')
export class ActivityController {
  constructor(
    private readonly auth: AuthService,
    private readonly governance: GovernanceService,
    private readonly audit: AuditStore,
  ) {}

  // The reverse-chronological timeline, filtered + paged. Defaults to a bounded time window so the
  // unbounded log is never loaded whole (DESIGN-0021 NFR).
  @Get('records')
  records(
    @Query('axis') axis?: string,
    @Query('actor') actor?: string,
    @Query('backend') backend?: string,
    @Query('outcome') outcome?: string,
    @Query('action') action?: string,
    @Query('runId') runId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
    @Headers('authorization') authorization?: string,
  ) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    const top = limit ? Number.parseInt(limit, 10) : undefined
    // A blank parameter is an absent one; an unknown value is refused rather than dropped, which
    // would answer an unfiltered page that merely looks filtered. A blank `from` must not skip the
    // default window either: '' bounds nothing and would read the whole log.
    const base: ActivityQuery = {
      axis: oneOf(axis, AXES, 'axis'),
      actor,
      backend,
      outcome: oneOf(outcome, OUTCOMES, 'outcome'),
      action,
      runId,
      from: from?.trim() ? from : defaultFrom(new Date().toISOString()),
      to: to?.trim() ? to : undefined,
      cursor,
      limit: top && Number.isFinite(top) ? top : undefined,
    }
    const q = scopeQuery(base, identity)
    return this.read(identity, 'activity.records.read', undefined, () =>
      queryRecords(this.audit, q),
    )
  }

  // Expand a run into the connector writes it caused — one lookup by `correlationId` (Story 4).
  @Get('trace/:correlationId')
  trace(
    @Param('correlationId') correlationId: string,
    @Headers('authorization') authorization?: string,
  ) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    return this.read(identity, 'activity.trace.read', correlationId, async () => {
      const entries = await this.audit.find({ runId: correlationId, order: 'oldest' })
      const records = scopeRecords(buildTrace(entries, correlationId).records, identity)
      return { correlationId, run: records.find((r) => r.axis === 'agent') ?? null, records }
    })
  }

  // Full detail of one record (Story 3) — role-scoped: a non-privileged principal may read only its own.
  @Get('record/:id')
  record(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    return this.read(identity, 'activity.record.read', id, async () => {
      const [entry] = await this.audit.find({ id, limit: 1 })
      if (!entry) throw new NotFoundException(`No audit record ${id}`)
      const rec = toRecord(entry)
      if (!canViewAllActivity(identity.role) && rec.actor !== identity.username) {
        throw new ForbiddenException('Not permitted to read this record')
      }
      return rec
    })
  }

  private read<T>(identity: Identity, action: string, target: string | undefined, fn: () => T) {
    return this.governance.govern({ identity, action, target }, fn)
  }
}

const AXES: readonly AuditAxis[] = ['connector', 'agent']
const OUTCOMES: readonly AuditOutcome[] = ['ok', 'denied', 'error']

function oneOf<T extends string>(v: string | undefined, allowed: readonly T[], name: string) {
  if (!v?.trim()) return undefined
  if (!(allowed as readonly string[]).includes(v)) {
    throw new BadRequestException(`Unknown ${name} '${v}' (expected ${allowed.join(' | ')})`)
  }
  return v as T
}
