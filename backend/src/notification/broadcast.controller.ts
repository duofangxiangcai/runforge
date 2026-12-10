import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
} from '@nestjs/common'
import { GroupRoleStore } from '../auth/group-role.store'
import { AuditStore } from '../core/audit/audit.store'
import { AuthService } from '../core/governance/auth.service'
import type { Identity } from '../core/governance/identity'
import { UsersService } from '../users/users.service'
import { resolveAudience } from './audience-resolution'
import type { NotificationAudience, NotificationChannel } from './notification.model'
import { NotificationRepo } from './notification.repo'
import { sha256Hex } from '../core/util/sha256'
import { Access } from '../core/governance/access.decorator'

const BROADCAST_ACTION = 'notification.broadcast.send'

interface BroadcastRequest {
  audience: NotificationAudience
  title: string
  summary: string
  link: string | null
  // Null means omitted -- `broadcast()` below maps that to `['inbox']` when it builds the event,
  // matching the openapi contract's own wording ("Omitted means the inbox only").
  channels: NotificationChannel[] | null
}

// `docs/api/notifications.openapi.yaml`'s `/notifications/broadcast`. Authenticates the way
// `inbox.controller.ts` does (`@Headers('authorization')` then `AuthService.authenticate`) and
// admin-gates the way `account-admin.controller.ts` does — a private `admin()` throwing
// `ForbiddenException` before anything else runs, no audit row for that refusal (a probe against
// this route is not itself the kind of write REQ-0040's `denied` row exists for). Unlike this route,
// `account-admin.controller.ts` does audit its refused writes.
//
// The audit entry for an ACCEPTED broadcast is written straight through `AuditStore`, not through
// `GovernanceService.govern()`: `govern()`'s `ok` row carries only `{actor, action, target,
// outcome}` (governance.service.ts), no free-form field, and the openapi contract requires the row
// to name the audience and the announcement — which needs `detail`, the field `govern()` never
// populates on success.
@Controller()
export class BroadcastController {
  constructor(
    private readonly auth: AuthService,
    private readonly users: UsersService,
    private readonly groupRoles: GroupRoleStore,
    private readonly repo: NotificationRepo,
    private readonly audit: AuditStore,
  ) {}

  @Access('admin')
  @Post('notifications/broadcast')
  @HttpCode(HttpStatus.ACCEPTED)
  async broadcast(
    @Body() body: unknown,
    @Headers('authorization') authorization?: string,
  ): Promise<{ dedupeKey: string; recipients: number }> {
    const identity = this.identify(authorization)
    const request = parseBroadcastRequest(body)

    if (request.audience.kind === 'role') {
      const grantedRoles = new Set((await this.groupRoles.list()).map((row) => row.role))
      if (!grantedRoles.has(request.audience.role)) {
        // "resolves to nobody" would also be a fair check (findAll + filter), but a role NO group
        // maps to is refused on that fact alone — a role could be granted today, mapped to zero
        // CURRENT users, and still be a legitimate audience for the next login through that group.
        throw new BadRequestException(
          `Role "${request.audience.role}" is granted by no group mapping, so an announcement to ` +
            'it would reach nobody',
        )
      }
    }

    const users = await this.users.findAll()
    const recipients = resolveAudience(request.audience, users)
    if (recipients.length === 0) {
      throw new BadRequestException('This audience resolves to no recipients')
    }

    const dedupeKey = `announcement.broadcast:${dedupeHashOf(request)}`
    // `NotificationRepo.publish` directly, not `NOTIFICATION_PORT`: the port's own adapter drops
    // the duplicate signal on purpose (its caller is a retried sweep tick, for which a duplicate is
    // the expected, silent outcome — outbox-notification.adapter.ts). Here the duplicate signal IS
    // the 409: a double-submitted form must not read as two announcements (openapi route
    // description).
    const created = await this.repo.publish({
      kind: 'announcement.broadcast',
      dedupeKey,
      audience: request.audience,
      subject: { title: request.title, summary: request.summary },
      link: request.link,
      actor: { name: identity.username },
      severity: 'info',
      // Omitted means the inbox only (openapi's own wording) — `KIND_DEFAULTS['announcement.
      // broadcast'].channels` includes teams, so without this the event would reach it regardless
      // of what the administrator asked for. The drain intersects this with the kind's own
      // channels, never widening past them.
      channels: request.channels ?? ['inbox'],
    })
    if (!created) {
      throw new ConflictException(
        'An announcement with this content is already queued or delivered',
      )
    }

    this.audit.append({
      actor: identity.username,
      action: BROADCAST_ACTION,
      target: dedupeKey,
      outcome: 'ok',
      axis: 'connector',
      detail: {
        audience: request.audience,
        title: request.title,
        summary: request.summary,
        recipients: recipients.length,
      },
    })

    return { dedupeKey, recipients: recipients.length }
  }

  private identify(authorization?: string): Identity {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    return identity
  }
}

// Deterministic, not random: a double-submitted form (the same audience/title/summary/link sent
// twice) must land on the SAME dedupe key, so the second attempt hits the 409 above instead of
// paging every recipient twice. A genuinely new announcement that happens to repeat the exact same
// text is the one case this also refuses — accepted, since the alternative (a fresh key per
// request) would make the 409 unreachable.
function dedupeHashOf(request: BroadcastRequest): string {
  const canonical = JSON.stringify({
    audience: request.audience,
    title: request.title,
    summary: request.summary,
    link: request.link,
  })
  return sha256Hex(canonical)
}

function parseBroadcastRequest(body: unknown): BroadcastRequest {
  const b = (body ?? {}) as Record<string, unknown>

  const title = typeof b.title === 'string' ? b.title.trim() : ''
  if (title.length < 1 || title.length > 120) {
    throw new BadRequestException('"title" must be 1-120 characters')
  }
  const summary = typeof b.summary === 'string' ? b.summary.trim() : ''
  if (summary.length < 1 || summary.length > 2000) {
    throw new BadRequestException('"summary" must be 1-2000 characters')
  }
  const link = typeof b.link === 'string' && b.link.length > 0 ? b.link : null

  return {
    audience: parseAudience(b.audience),
    title,
    summary,
    link,
    channels: parseChannels(b.channels),
  }
}

function parseAudience(value: unknown): NotificationAudience {
  const a = value as { kind?: unknown; role?: unknown } | null | undefined
  if (a?.kind === 'everyone') return { kind: 'everyone' }
  if (a?.kind === 'role') {
    const role = typeof a.role === 'string' ? a.role.trim() : ''
    if (!role) throw new BadRequestException('"audience.role" is required')
    return { kind: 'role', role }
  }
  throw new BadRequestException(
    '"audience" must be { kind: "everyone" } or { kind: "role", role: string }',
  )
}

function parseChannels(value: unknown): NotificationChannel[] | null {
  if (value === undefined) return null
  if (!Array.isArray(value) || !value.every((v) => v === 'inbox' || v === 'teams')) {
    throw new BadRequestException('"channels" must be an array of "inbox" and/or "teams"')
  }
  return value as NotificationChannel[]
}
