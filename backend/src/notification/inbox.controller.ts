import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  Res,
  ForbiddenException,
} from '@nestjs/common'
import type { Response } from 'express'
import { Public } from '../core/governance/public.decorator'
import { AuthService } from '../core/governance/auth.service'
import type { Identity } from '../core/governance/identity'
import { UsersService } from '../users/users.service'
import { memberEmailFor } from './audience-resolution'
import { KIND_DEFAULTS } from './kind-defaults'
import { NotificationMessageRepo, type NotificationMessageItem } from './notification-message.repo'
import { NotificationPreferenceRepo, type PreferenceInput } from './notification-preference.repo'
import type { NotificationKind } from './notification.model'
import { Access } from '../core/governance/access.decorator'

const DEFAULT_LIMIT = 25
const MIN_LIMIT = 1
const MAX_LIMIT = 100
const MAX_BULK_IDS = 200

// The heartbeat keeps intermediaries from closing an idle SSE connection. Changes are not polled:
// `NotificationMessageRepo.changes` signals them (see `stream`).
const STREAM_HEARTBEAT_MS = 25_000
const STREAM_COALESCE_MS = 250
const MAX_TIMER_MS = 2 ** 31 - 1

type BulkSelection = { ids: string[] } | { all: true }

// The inbox API (docs/api/notifications.openapi.yaml) minus `/notifications/broadcast`, which a
// later task owns. Authenticates the way `activity.controller.ts` does — `@Headers('authorization')`
// then `AuthService.authenticate` — and no route accepts a subscriber id from its caller: the subject
// is always resolved from the bearer token (global-constraints.md).
//
// No `@Controller('notifications')` prefix: `/notification-preferences` is a sibling top-level path,
// not nested under `/notifications`, so every route below carries its own full path instead.
@Access('service-checked', "every route is scoped to the caller's own subscriber")
@Controller()
export class InboxController {
  constructor(
    private readonly auth: AuthService,
    private readonly users: UsersService,
    private readonly messages: NotificationMessageRepo,
    private readonly preferences: NotificationPreferenceRepo,
  ) {}

  @Get('notifications')
  async list(
    @Query('read') read?: string,
    @Query('archived') archived?: string,
    @Query('snoozed') snoozed?: string,
    @Query('kind') kind?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
    @Headers('authorization') authorization?: string,
  ) {
    const { subscriberId } = await this.identify(authorization)
    const now = new Date().toISOString()
    // Deliberately a pure read: listing sets nothing. The inbox calls `POST /notifications/seen`
    // itself, as a second, explicit request — see that route.
    return this.messages.list(subscriberId, {
      limit: parseLimit(limit),
      cursor,
      archived: parseBoolQuery(archived) ?? false,
      read: parseBoolQuery(read),
      snoozed: parseBoolQuery(snoozed) ?? false,
      kind,
      now,
    })
  }

  @Get('notifications/count')
  async count(@Headers('authorization') authorization?: string) {
    const { subscriberId } = await this.identify(authorization)
    return this.messages.count(subscriberId, new Date().toISOString())
  }

  // Server-sent events announcing that the caller's inbox changed. A bare `changed` event, no
  // payload — the page refetches through the routes above (openapi route description). Auth happens
  // before any SSE header goes out: once the 200 + `text/event-stream` header is on the wire, all
  // that's left to say is a frame in the stream, and a frame in the stream is not a 401 (the same
  // ordering `kb.controller.ts` uses for its own admission checks).
  //
  // THE ONE ROUTE OF THIS CONTROLLER THAT TAKES ITS CREDENTIAL FROM THE QUERY STRING. `EventSource`,
  // the only browser API that speaks server-sent events, cannot set request headers at all. What
  // goes into the URL is a one-time stream ticket (`POST /api/auth/stream-ticket`, itself an
  // ordinary header-authenticated call), never the session bearer: a query string is logged by
  // proxies and kept in browser history, and a ticket read there is already spent, good for nothing
  // but this one kind of stream, and dead after 60 seconds or with its session. The session bearer,
  // offered here, is not a ticket and gets 401; so does an Authorization header, which this route
  // does not read. The principal is the ticket's session's at connect time. The precedent the
  // frontend once cited, `gateway/mcp/mcp.controller.ts`, is an UNAUTHENTICATED route and carries
  // nothing across.
  @Public('stream-ticket')
  @Get('notifications/stream')
  async stream(@Res() res: Response, @Query('ticket') ticket?: string): Promise<void> {
    const identity = this.auth.redeemStreamTicket(ticket, 'notifications')
    const subscriberId = await this.subscriberIdFor(identity)

    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    })

    // No polling: the repo's per-process signal fires when this subscriber's messages are created,
    // read, archived and so on. The frontend refetches on 'changed', so the event carries no counts.
    // One 'changed' goes out on connect (covers the gap since the bell's first fetch and every
    // reconnect), emits are coalesced into one trailing write, and one timer waits for the next
    // snooze expiry, which raises no signal by itself.
    const CHANGED = 'event: changed\ndata:\n\n'
    let closed = false
    let pending: NodeJS.Timeout | undefined
    let expiry: NodeJS.Timeout | undefined
    const arm = async () => {
      clearTimeout(expiry)
      expiry = undefined
      const now = new Date()
      const next = await this.messages
        .nextSnoozeExpiry(subscriberId, now.toISOString())
        .catch(() => null)
      if (closed || !next) return
      clearTimeout(expiry)
      expiry = setTimeout(
        schedule,
        Math.min(Math.max(new Date(next).getTime() - Date.now(), 0), MAX_TIMER_MS),
      )
    }
    const schedule = () => {
      pending ??= setTimeout(() => {
        pending = undefined
        res.write(CHANGED)
        void arm()
      }, STREAM_COALESCE_MS)
    }
    this.messages.changes.on(subscriberId, schedule)
    res.write(CHANGED)
    void arm()
    const heartbeat = setInterval(() => {
      res.write(': heartbeat\n\n')
    }, STREAM_HEARTBEAT_MS)

    res.on('close', () => {
      closed = true
      this.messages.changes.off(subscriberId, schedule)
      clearInterval(heartbeat)
      clearTimeout(pending)
      clearTimeout(expiry)
      res.end()
    })
  }

  @Patch('notifications/:id/read')
  async readOne(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    const { subscriberId } = await this.identify(authorization)
    const changed = await this.messages.markRead(subscriberId, [id], new Date().toISOString())
    if (changed === 0) throw notFound(id)
    return this.mustGetOne(subscriberId, id)
  }

  @Patch('notifications/:id/unread')
  async unreadOne(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    const { subscriberId } = await this.identify(authorization)
    // Throws NotFoundException itself — see the repo method's own comment.
    await this.messages.markUnread(subscriberId, id)
    return this.mustGetOne(subscriberId, id)
  }

  @Patch('notifications/:id/archive')
  async archiveOne(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    const { subscriberId } = await this.identify(authorization)
    const changed = await this.messages.archive(subscriberId, [id], new Date().toISOString())
    if (changed === 0) throw notFound(id)
    return this.mustGetOne(subscriberId, id)
  }

  @Patch('notifications/:id/unarchive')
  async unarchiveOne(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    const { subscriberId } = await this.identify(authorization)
    await this.messages.unarchive(subscriberId, id)
    return this.mustGetOne(subscriberId, id)
  }

  @Patch('notifications/:id/snooze')
  async snoozeOne(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('authorization') authorization?: string,
  ) {
    const { subscriberId } = await this.identify(authorization)
    const untilIso = parseSnoozeUntil(body)
    await this.messages.snooze(subscriberId, id, untilIso)
    return this.mustGetOne(subscriberId, id)
  }

  @Patch('notifications/:id/unsnooze')
  async unsnoozeOne(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    const { subscriberId } = await this.identify(authorization)
    await this.messages.unsnooze(subscriberId, id)
    return this.mustGetOne(subscriberId, id)
  }

  // That 200 has to be written down, because `@Post` answers 201 on its own — the same hole
  // `doc-agent.controller.ts` and `kb-write.controller.ts` both close for their own POSTs. The
  // contract (`docs/api/notifications.openapi.yaml`'s `BulkResult` response) is 200 for all four
  // bulk routes below: none of them creates a resource the caller can address, so 201 would be a
  // claim these routes never make.
  @Post('notifications/seen')
  @HttpCode(HttpStatus.OK)
  async bulkSeen(@Body() body: unknown, @Headers('authorization') authorization?: string) {
    const { subscriberId } = await this.identify(authorization)
    const now = new Date().toISOString()
    const ids = await this.resolveSelection(subscriberId, body, now)
    return { changed: await this.messages.markSeen(subscriberId, ids, now) }
  }

  @Post('notifications/read')
  @HttpCode(HttpStatus.OK)
  async bulkRead(@Body() body: unknown, @Headers('authorization') authorization?: string) {
    const { subscriberId } = await this.identify(authorization)
    const now = new Date().toISOString()
    const ids = await this.resolveSelection(subscriberId, body, now)
    return { changed: await this.messages.markRead(subscriberId, ids, now) }
  }

  @Post('notifications/archive')
  @HttpCode(HttpStatus.OK)
  async bulkArchive(@Body() body: unknown, @Headers('authorization') authorization?: string) {
    const { subscriberId } = await this.identify(authorization)
    const now = new Date().toISOString()
    const ids = await this.resolveSelection(subscriberId, body, now)
    return { changed: await this.messages.archive(subscriberId, ids, now) }
  }

  @Post('notifications/read-archive')
  @HttpCode(HttpStatus.OK)
  async bulkArchiveRead(@Headers('authorization') authorization?: string) {
    const { subscriberId } = await this.identify(authorization)
    return { changed: await this.messages.archiveRead(subscriberId, new Date().toISOString()) }
  }

  @Get('notification-preferences')
  async listPreferences(@Headers('authorization') authorization?: string) {
    const { subscriberId } = await this.identify(authorization)
    return this.preferences.listResolved(subscriberId)
  }

  @Patch('notification-preferences')
  async updateGlobalPreference(
    @Body() body: unknown,
    @Headers('authorization') authorization?: string,
  ) {
    const { identity, subscriberId } = await this.identify(authorization)
    await this.preferences.upsert(subscriberId, null, parsePreferenceInput(body), identity.username)
    const resolved = await this.preferences.listResolved(subscriberId)
    return resolved.global
  }

  @Patch('notification-preferences/:kind')
  async updateKindPreference(
    @Param('kind') kind: string,
    @Body() body: unknown,
    @Headers('authorization') authorization?: string,
  ) {
    const { identity, subscriberId } = await this.identify(authorization)
    if (!isKnownKind(kind)) {
      throw new BadRequestException(`Unknown notification kind: ${kind}`)
    }
    // May throw ConflictException (409) for a read-only kind — NotificationPreferenceRepo.upsert's
    // own concern, not re-checked here, so there is exactly one place that decides read-only.
    await this.preferences.upsert(subscriberId, kind, parsePreferenceInput(body), identity.username)
    const resolved = await this.preferences.listResolved(subscriberId)
    // Present because `upsert` just wrote a row for this exact kind — `listResolved` always returns
    // one entry per KIND_DEFAULTS key, and `kind` was already checked against that same set above.
    return resolved.kinds.find((k) => k.kind === kind)
  }

  private async identify(
    authorization?: string,
  ): Promise<{ identity: Identity; subscriberId: string }> {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    const subscriberId = await this.subscriberIdFor(identity)
    return { identity, subscriberId }
  }

  // Joins Identity -> `users` the way `projects.repo.ts` does (`${username}@de.example.com`), with two
  // corrections fix round 2 found necessary — do not repeat either without re-reading the sources
  // named below, both of which contradict what a first read suggests:
  //
  // 1. `identity.email` is preferred WHEN PRESENT, but it is essentially never present at sign-in.
  //    `auth-account.store.ts`'s `upsertSsoAccount` says so in its own comment ("Does not set `email`
  //    — the ERPNext identity is resolved separately... not derived from the SSO claim") and its
  //    INSERT/ON CONFLICT column lists both omit it. So this is a real preference, not the common
  //    case — nearly every request falls through to point 2.
  // 2. The `${username}@de.example.com` convention only applies when `username` is NOT already an email.
  //    For an SSO login, `oidc.controller.ts`'s `upsertSsoAccount({ username: claims.email, ... })`
  //    makes `identity.username` the Keycloak email itself — appending `@de.example.com` to that produces
  //    `alice@real-domain.example@de.example.com`, which can never equal the plain `claims.email` that
  //    `UsersService.ensureFromSso` actually wrote into `users.email` on the very same sign-in. Every
  //    SSO account got a 401 from every route until this was caught: demo/local usernames have no
  //    `@`, so the bug never showed up against the accounts this file's own tests use.
  //
  // The rule itself is `memberEmailFor` in `audience-resolution.ts`, shared with the boot-time member
  // provisioning (`auth/member-provisioning.ts`), so the row provisioned for an account is the row
  // found here.
  private async subscriberIdFor(identity: Identity): Promise<string> {
    const email = memberEmailFor(identity)
    const users = await this.users.findAll()
    const match = users.find((u) => u.email.toLowerCase() === email)
    if (!match) {
      // 403, not 401: the caller IS authenticated, only has no member row. A 401 tells the browser
      // the session is gone and signs the person out, on every page load.
      throw new ForbiddenException('No workbench account for this identity')
    }
    return String(match.id)
  }

  private async mustGetOne(subscriberId: string, id: string): Promise<NotificationMessageItem> {
    const item = await this.messages.getOne(subscriberId, id)
    if (!item) throw notFound(id)
    return item
  }

  // `{ ids }` is used verbatim; `{ all: true }` is resolved against the caller's DEFAULT list filter
  // (not archived, not snoozed) at this moment — computed server-side so it cannot drift between a
  // client listing the ids and sending them (the `read-archive` route's own reasoning, applied here
  // to the general "all" selection too).
  private async resolveSelection(
    subscriberId: string,
    body: unknown,
    now: string,
  ): Promise<string[]> {
    const selection = parseBulkSelection(body)
    if ('ids' in selection) return selection.ids
    const page = await this.messages.list(subscriberId, { archived: false, snoozed: false, now })
    return page.items.map((item) => item.id)
  }
}

function notFound(id: string): NotFoundException {
  // Not "forbidden": a 403 here would itself confirm that somebody else's notification exists.
  return new NotFoundException(`Notification ${id} not found`)
}

function parseBoolQuery(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined
  return value === 'true'
}

function parseLimit(value: string | undefined): number {
  if (value === undefined) return DEFAULT_LIMIT
  const parsed = Number.parseInt(value, 10)
  if (!Number.isFinite(parsed)) return DEFAULT_LIMIT
  return Math.min(MAX_LIMIT, Math.max(MIN_LIMIT, parsed))
}

function parseSnoozeUntil(body: unknown): string {
  const until = (body as { until?: unknown } | null)?.until
  if (typeof until !== 'string' || until.length === 0) {
    throw new BadRequestException('"until" is required')
  }
  const ms = Date.parse(until)
  if (Number.isNaN(ms)) {
    throw new BadRequestException('"until" must be a valid date-time')
  }
  // A snooze that has already expired is a no-op the caller would read as success (openapi route
  // description) — refused rather than silently accepted.
  if (ms <= Date.now()) {
    throw new BadRequestException('"until" must be in the future')
  }
  return new Date(ms).toISOString()
}

function parseBulkSelection(body: unknown): BulkSelection {
  const b = body as Record<string, unknown> | null | undefined
  if (b && Array.isArray(b.ids)) {
    if (b.ids.length === 0) {
      throw new BadRequestException('"ids" must contain at least one id')
    }
    if (b.ids.length > MAX_BULK_IDS) {
      throw new BadRequestException(`"ids" may contain at most ${MAX_BULK_IDS} entries`)
    }
    if (!b.ids.every((entry) => typeof entry === 'string')) {
      throw new BadRequestException('"ids" must be an array of strings')
    }
    return { ids: b.ids as string[] }
  }
  if (b?.all === true) {
    return { all: true }
  }
  throw new BadRequestException('Provide either "ids" (1-200) or "all": true')
}

function parsePreferenceInput(body: unknown): PreferenceInput {
  const b = (body ?? {}) as Record<string, unknown>
  const all = b.all as Record<string, unknown> | undefined
  const channels = b.channels as Record<string, unknown> | undefined
  const inbox = channels?.inbox as Record<string, unknown> | undefined
  const teams = channels?.teams as Record<string, unknown> | undefined
  return {
    all: all && typeof all.enabled === 'boolean' ? { enabled: all.enabled } : undefined,
    channels: {
      inbox: inbox && typeof inbox.enabled === 'boolean' ? { enabled: inbox.enabled } : undefined,
      teams: teams && typeof teams.enabled === 'boolean' ? { enabled: teams.enabled } : undefined,
    },
  }
}

function isKnownKind(kind: string): kind is NotificationKind {
  return Object.hasOwn(KIND_DEFAULTS, kind)
}
