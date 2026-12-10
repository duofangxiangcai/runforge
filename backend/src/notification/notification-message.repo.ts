import { Inject, Injectable, NotFoundException } from '@nestjs/common'
import { EventEmitter } from 'node:events'
import { Pool, type QueryResult } from 'pg'
import { PG_POOL } from '../core/db/database.module'
import { isoOrNull } from '../core/util/iso'

// One page of the caller's inbox, plus the cursor for the next one. `nextCursor` is `null` when this
// page reached the end — never an empty string, which a client could mistake for "there is a next
// page, its cursor is just blank".
export interface NotificationMessagePage {
  items: NotificationMessageItem[]
  nextCursor: string | null
}

// Mirrors the `Notification` schema in docs/api/notifications.openapi.yaml field for field. `kind`,
// `title`, `summary` and `link` are not columns on `notification_message` at all — they live on the
// `notification` row this message points at, and every read here joins for them. `cta` and
// `completedAt` are the opposite: only `notification_message` has those columns (`notification` has
// no `cta`/`completed_at` of its own), so they always come from the message row.
export interface NotificationMessageItem {
  id: string
  kind: string
  title: string
  summary: string
  link: string | null
  seen: boolean
  read: boolean
  archived: boolean
  firstSeenAt: string | null
  lastSeenAt: string | null
  lastReadAt: string | null
  archivedAt: string | null
  snoozedUntil: string | null
  completedAt: string | null
  severity: 'info' | 'warning' | 'critical' | null
  tags: string[]
  actor: { name: string; avatar: string | null } | null
  cta: { label: string; url: string }[]
  createdAt: string
}

export interface ListOptions {
  // Required for the paged route; the internal "every item matching the default filter" resolution
  // used for a `{ all: true }` bulk selection omits it to read every matching row.
  limit?: number
  cursor?: string | null
  archived?: boolean
  // Omitted returns both read and unread, matching the route's own "Omitted returns both".
  read?: boolean
  // false (the default): hide a still-snoozed item, which is the entire snooze mechanism. true: show
  // only items CURRENTLY snoozed into the future — the inbox's "Snoozed" view, symmetric with how
  // `archived` narrows to one state rather than only lifting an exclusion.
  snoozed?: boolean
  kind?: string
  now?: string
}

// The fields both `list()` and `count()` filter on, written once and shared: a badge that counts an
// item the list does not show is the bug this feature is most likely to ship.
const VISIBLE = `(m.snoozed_until is null or m.snoozed_until <= $now::timestamptz)`

// Minimal on purpose: only the write the drain needs (`create`). Task 6 completes this repo with the
// inbox's read paths — list, seen, read, archive.
@Injectable()
export class NotificationMessageRepo {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  // The per-process "inbox changed" signal: emitted (event name = subscriber id) after every write
  // below, so an open SSE stream reads counts only when its own subscriber's inbox changed.
  // Single replica by design; a second replica's writes would not reach this process's streams.
  readonly changes = new EventEmitter().setMaxListeners(0)

  private async write(subscriberId: string, sql: string, params: unknown[]): Promise<QueryResult> {
    const res = await this.pool.query(sql, params)
    if (res.rowCount) this.changes.emit(subscriberId)
    return res
  }

  async create(input: { notificationId: string; subscriberId: string }): Promise<void> {
    await this.write(
      input.subscriberId,
      `insert into notification_message (notification_id, subscriber_id)
       values ($1, $2)
       on conflict (notification_id, subscriber_id) do nothing`,
      [input.notificationId, input.subscriberId],
    )
  }

  async list(subscriberId: string, options: ListOptions): Promise<NotificationMessagePage> {
    const now = options.now ?? new Date().toISOString()
    const archived = options.archived ?? false
    const conditions = [`m.subscriber_id = $1`, `m.archived = $2`]
    const params: unknown[] = [subscriberId, archived]

    const nowPosition = params.length + 1
    params.push(now)
    if (options.snoozed) {
      // The "Snoozed" view: only items the default predicate would hide, not both at once — the two
      // are mutually exclusive, so applying VISIBLE as well would always match zero rows.
      conditions.push(`not ${withPositional(VISIBLE, nowPosition)}`)
    } else {
      conditions.push(withPositional(VISIBLE, nowPosition))
    }
    if (options.read !== undefined) {
      params.push(options.read)
      conditions.push(`m.read = $${params.length}`)
    }
    if (options.kind !== undefined) {
      params.push(options.kind)
      conditions.push(`n.kind = $${params.length}`)
    }
    if (options.cursor) {
      const cursor = decodeCursor(options.cursor)
      params.push(cursor.createdAt, cursor.id)
      conditions.push(
        `(m.created_at, m.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`,
      )
    }

    // limit + 1: the extra row (if present) tells us whether a next page exists, without a second
    // count query.
    const hasLimit = options.limit !== undefined
    if (hasLimit) {
      params.push((options.limit as number) + 1)
    }

    const { rows } = await this.pool.query(
      `select m.id, n.kind, n.subject, n.link, m.seen, m.read, m.archived,
              m.first_seen_at, m.last_seen_at, m.last_read_at, m.archived_at, m.snoozed_until,
              m.completed_at, n.severity, n.tags, n.actor, m.cta, m.created_at
         from notification_message m
         join notification n on n.id = m.notification_id
        where ${conditions.join(' and ')}
        order by m.created_at desc, m.id desc
        ${hasLimit ? `limit $${params.length}` : ''}`,
      params,
    )

    const items = rows.map(toItem)
    if (!hasLimit) {
      return { items, nextCursor: null }
    }
    const limit = options.limit as number
    const page = items.slice(0, limit)
    const last = page.at(-1)
    const nextCursor = items.length > limit && last ? encodeCursor(last.createdAt, last.id) : null
    return { items: page, nextCursor }
  }

  // One item, by id, for the single-item routes to return after mutating it. Not filtered by
  // archived/snoozed — those are list-visibility rules, and a route that just archived or snoozed an
  // item still has to hand back the item it acted on, not "not found".
  async getOne(subscriberId: string, id: string): Promise<NotificationMessageItem | null> {
    const { rows } = await this.pool.query(
      `select m.id, n.kind, n.subject, n.link, m.seen, m.read, m.archived,
              m.first_seen_at, m.last_seen_at, m.last_read_at, m.archived_at, m.snoozed_until,
              m.completed_at, n.severity, n.tags, n.actor, m.cta, m.created_at
         from notification_message m
         join notification n on n.id = m.notification_id
        where m.subscriber_id = $1 and m.id = $2`,
      [subscriberId, id],
    )
    return rows[0] ? toItem(rows[0]) : null
  }

  async count(subscriberId: string, now: string): Promise<{ unseen: number; unread: number }> {
    const { rows } = await this.pool.query(
      `select count(*) filter (where not m.seen) as unseen,
              count(*) filter (where not m.read) as unread
         from notification_message m
        where m.subscriber_id = $1 and m.archived = false and ${withPositional(VISIBLE, 2)}`,
      [subscriberId, now],
    )
    return { unseen: Number(rows[0].unseen), unread: Number(rows[0].unread) }
  }

  // The instant the next still-snoozed message of this subscriber becomes visible again, or null.
  async nextSnoozeExpiry(subscriberId: string, now: string): Promise<string | null> {
    const { rows } = await this.pool.query(
      `select min(m.snoozed_until) as at
         from notification_message m
        where m.subscriber_id = $1 and m.archived = false and m.snoozed_until > $2::timestamptz`,
      [subscriberId, now],
    )
    return rows[0]?.at ? new Date(rows[0].at).toISOString() : null
  }

  // Bulk-only call site (`POST /notifications/seen`) — there is no single-item "mark seen" route, so
  // this never has to decide between a 404 and a bulk count the way markRead/archive do.
  //
  // Deliberately NOT conditioned on `m.seen = false`: the first sighting must stay put (`coalesce`),
  // but every later sighting still has to move `last_seen_at` forward, or a person who opens the
  // inbox on Monday and again on Friday would show a `lastSeenAt` still reading Monday.
  async markSeen(subscriberId: string, ids: string[], nowIso: string): Promise<number> {
    if (ids.length === 0) return 0
    const res = await this.write(
      subscriberId,
      `update notification_message m
          set seen = true,
              first_seen_at = coalesce(m.first_seen_at, $3::timestamptz),
              last_seen_at = $3::timestamptz
        where m.subscriber_id = $1 and m.id = any($2::uuid[])`,
      [subscriberId, ids, nowIso],
    )
    return res.rowCount ?? 0
  }

  // Shared by the single-item route (`ids = [id]`, the controller 404s on a zero count) and the bulk
  // route (the controller returns the count as-is).
  async markRead(subscriberId: string, ids: string[], nowIso: string): Promise<number> {
    if (ids.length === 0) return 0
    const res = await this.write(
      subscriberId,
      `update notification_message m
          set read = true, last_read_at = coalesce(m.last_read_at, $3::timestamptz)
        where m.subscriber_id = $1 and m.id = any($2::uuid[])`,
      [subscriberId, ids, nowIso],
    )
    return res.rowCount ?? 0
  }

  // Single-item only (no bulk "unread" route exists), so this throws directly rather than returning
  // a count the controller would have to turn into a 404 itself. Clears `lastReadAt` — `seen` and
  // `firstSeenAt`/`lastSeenAt` are untouched, matching the route's own description: "seen is
  // untouched — having seen it remains true."
  async markUnread(subscriberId: string, id: string): Promise<void> {
    const res = await this.write(
      subscriberId,
      `update notification_message set read = false, last_read_at = null
        where subscriber_id = $1 and id = $2`,
      [subscriberId, id],
    )
    this.assertFound(res.rowCount, id)
  }

  // Shared by the single-item route and the bulk route, the same split as `markRead`. Archiving also
  // marks read: an archived-but-unread item would keep demanding attention from a list nobody looks
  // at. Not conditioned on `m.archived = false` for `read`/`last_read_at` — an already-archived item
  // re-archived (the bulk `{ all: true }` path can retry one) must not clear an existing
  // `last_read_at` back to "now".
  async archive(subscriberId: string, ids: string[], nowIso: string): Promise<number> {
    if (ids.length === 0) return 0
    const res = await this.write(
      subscriberId,
      `update notification_message m
          set archived = true, archived_at = $3::timestamptz,
              read = true, last_read_at = coalesce(m.last_read_at, $3::timestamptz)
        where m.subscriber_id = $1 and m.id = any($2::uuid[]) and m.archived = false`,
      [subscriberId, ids, nowIso],
    )
    return res.rowCount ?? 0
  }

  // Single-item only (no bulk "unarchive" route exists). Not conditioned on `archived = true`: a
  // repeat call on an already-unarchived item is a harmless no-op, not a "not found" — the row for
  // this subscriber does exist.
  async unarchive(subscriberId: string, id: string): Promise<void> {
    const res = await this.write(
      subscriberId,
      `update notification_message set archived = false, archived_at = null
        where subscriber_id = $1 and id = $2`,
      [subscriberId, id],
    )
    this.assertFound(res.rowCount, id)
  }

  // Single-item only. The snooze predicate itself lives in VISIBLE, shared by list()/count() — this
  // only ever writes the timestamp those read the value back out of. `untilIso` in the past is
  // refused by the controller (400) before this is ever called.
  async snooze(subscriberId: string, id: string, untilIso: string): Promise<void> {
    const res = await this.write(
      subscriberId,
      `update notification_message set snoozed_until = $3::timestamptz
        where subscriber_id = $1 and id = $2`,
      [subscriberId, id, untilIso],
    )
    this.assertFound(res.rowCount, id)
  }

  // Single-item only. "Bring it back now" — clears the snooze regardless of whether it had already
  // expired, so a person acting on a notification that just reappeared on its own is not a no-op
  // that reads as broken.
  async unsnooze(subscriberId: string, id: string): Promise<void> {
    const res = await this.write(
      subscriberId,
      `update notification_message set snoozed_until = null
        where subscriber_id = $1 and id = $2`,
      [subscriberId, id],
    )
    this.assertFound(res.rowCount, id)
  }

  // "Tidy up what I have dealt with", computed server-side from the read state at this moment — never
  // from a client-supplied id list, which could drift between listing and sending (route description).
  async archiveRead(subscriberId: string, nowIso: string): Promise<number> {
    const res = await this.write(
      subscriberId,
      `update notification_message m
          set archived = true, archived_at = $2::timestamptz
        where m.subscriber_id = $1 and m.archived = false and m.read = true`,
      [subscriberId, nowIso],
    )
    return res.rowCount ?? 0
  }

  // Every write above is scoped by `subscriber_id = $1`; a zero row-count means either the id does
  // not exist or it belongs to somebody else, and the two must read identically. 404, never 403 — a
  // 403 would itself confirm that somebody else's notification exists (route description).
  private assertFound(rowCount: number | null | undefined, id: string): void {
    if (!rowCount) {
      throw new NotFoundException(`Notification ${id} not found`)
    }
  }
}

// JSONB text fields hold strings; a number still prints, anything else reads as empty.
const textOf = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : ''

function toItem(row: Record<string, unknown>): NotificationMessageItem {
  const subject = row.subject as { title?: unknown; summary?: unknown } | null
  const actor = row.actor as { name?: unknown; avatar?: unknown } | null
  return {
    id: String(row.id),
    kind: String(row.kind),
    title: textOf(subject?.title),
    summary: textOf(subject?.summary),
    link: typeof row.link === 'string' ? row.link : null,
    seen: Boolean(row.seen),
    read: Boolean(row.read),
    archived: Boolean(row.archived),
    firstSeenAt: isoOrNull(row.first_seen_at),
    lastSeenAt: isoOrNull(row.last_seen_at),
    lastReadAt: isoOrNull(row.last_read_at),
    archivedAt: isoOrNull(row.archived_at),
    snoozedUntil: isoOrNull(row.snoozed_until),
    completedAt: isoOrNull(row.completed_at),
    severity: (row.severity as 'info' | 'warning' | 'critical' | null) ?? null,
    tags: Array.isArray(row.tags) ? (row.tags as string[]) : [],
    actor: actor ? { name: textOf(actor.name), avatar: textOf(actor.avatar) || null } : null,
    cta: Array.isArray(row.cta) ? (row.cta as { label: string; url: string }[]) : [],
    createdAt: isoOrNull(row.created_at) ?? '',
  }
}

// Keyset pagination cursor: the last row's `(created_at, id)` pair, base64-encoded so it is opaque to
// the client — nothing about ordering should be inferred from its shape.
function encodeCursor(createdAt: string, id: string): string {
  return Buffer.from(`${createdAt}|${id}`, 'utf8').toString('base64url')
}

function decodeCursor(cursor: string): { createdAt: string; id: string } {
  const [createdAt, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|')
  return { createdAt, id }
}

// `VISIBLE` is written with a `$now` placeholder so it can be shared at different positional offsets
// depending on how many other conditions precede it in a given query; this substitutes the real `$n`.
function withPositional(sql: string, position: number): string {
  return sql.replace('$now', `$${position}`)
}
