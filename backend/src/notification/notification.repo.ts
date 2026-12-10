import { Inject, Injectable } from '@nestjs/common'
import { Pool } from 'pg'
import { PG_POOL } from '../core/db/database.module'
import type { DeliveryStatus, ExecutionStatus, NotificationChannel } from './notification.model'
import type { NotificationEvent, QueryRunner } from './notification.port'

// Six attempts at this backoff give gaps of 5, 10, 20, 40 and 80 minutes — about two and a half
// hours end to end: long enough to ride out a redeploy of the Teams flow, short enough that a
// genuinely dead channel is reported the same working day.
const MAX_ATTEMPTS = 6
const BASE_BACKOFF_MS = 5 * 60 * 1000

export interface DueNotification {
  id: string
  kind: NotificationEvent['kind']
  dedupeKey: string
  audience: NotificationEvent['audience']
  subject: NotificationEvent['subject']
  link: string | null
  // Null means no per-event override — the drain uses the kind's own `KIND_DEFAULTS` channels
  // unchanged. See `notification.port.ts`'s `NotificationEvent.channels` doc comment.
  channels: NotificationChannel[] | null
}

export interface ExistingDelivery {
  subscriberId: string
  channel: NotificationChannel
  status: DeliveryStatus
  // When a `pending` row becomes eligible again after a failure. `null` means "now" — either it has
  // never been attempted, or the backoff has already been cleared. Carried out of the repo because
  // `claimDue` returns a notification when ANY ONE of its deliveries is due, so the drain has to
  // re-apply the same predicate per delivery; without it, one due delivery drags every backed-off
  // sibling into the pass with it and retries them ahead of their own schedule.
  nextAttemptAt: string | null
}

@Injectable()
export class NotificationRepo {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  // False means this dedupe key is already present — the expected outcome of a retried tick, not a
  // fault, so the caller does not raise.
  async publish(event: NotificationEvent, runner: QueryRunner = this.pool): Promise<boolean> {
    const res = await runner.query(
      `insert into notification (kind, dedupe_key, audience, subject, link, actor, severity, tags, channels)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       on conflict (dedupe_key) do nothing`,
      [
        event.kind,
        event.dedupeKey,
        JSON.stringify(event.audience),
        JSON.stringify(event.subject),
        event.link,
        event.actor ? JSON.stringify(event.actor) : null,
        event.severity ?? null,
        event.tags ?? [],
        event.channels ?? null,
      ],
    )
    return (res.rowCount ?? 0) > 0
  }

  // Due when a notification has never been expanded into deliveries (`expanded_at is null`) or has
  // at least one delivery that is pending and not backed off. `expanded_at` is a fact the row
  // itself records, deliberately not inferred from "no delivery rows exist": deliveries are pruned
  // once terminal, so an absence of child rows is ALSO what a fully-delivered, already-pruned
  // notification looks like — keying on that would make it look freshly published again on every
  // prune interval, forever. Oldest first, so a backlog drains in the order the events happened.
  async claimDue(nowIso: string, limit: number): Promise<DueNotification[]> {
    const { rows } = await this.pool.query(
      `select n.id, n.kind, n.dedupe_key, n.audience, n.subject, n.link, n.channels
         from notification n
        where n.expanded_at is null
           or exists (
             select 1 from notification_delivery d
              where d.notification_id = n.id
                and d.status = 'pending'
                and (d.next_attempt_at is null or d.next_attempt_at <= $1::timestamptz)
           )
        order by n.created_at
        limit $2`,
      [nowIso, limit],
    )
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      dedupeKey: r.dedupe_key,
      audience: r.audience,
      subject: r.subject,
      link: r.link,
      channels: r.channels ?? null,
    }))
  }

  // Marks a notification as having had its deliveries created. Called by the drain once it has
  // written the per-subscriber `notification_delivery` rows for this notification — not by
  // `publish`, since publish only writes the descriptor row and does not know the audience's
  // members. `where expanded_at is null` makes a repeat call harmless.
  async markExpanded(id: string): Promise<void> {
    await this.pool.query(
      `update notification set expanded_at = now() where id = $1 and expanded_at is null`,
      [id],
    )
  }

  // What has already been attempted for this notification, so the drain can attempt only what is
  // still `pending`. `claimDue` returns a notification when ANY one of its deliveries is due, and
  // without this read the drain would re-run every recipient × channel on every retry pass: the
  // inbox insert is idempotent and hides it, but a Teams post is not, so one failed card reposts to
  // everyone already `sent`, on each of the six backoff passes. Read the state, never infer it —
  // the same rule `expanded_at` exists for, one level down.
  async listDeliveries(id: string): Promise<ExistingDelivery[]> {
    const { rows } = await this.pool.query(
      `select subscriber_id, channel, status, next_attempt_at
         from notification_delivery where notification_id = $1`,
      [id],
    )
    return rows.map((r) => ({
      subscriberId: r.subscriber_id,
      channel: r.channel,
      status: r.status,
      nextAttemptAt: r.next_attempt_at ? new Date(r.next_attempt_at).toISOString() : null,
    }))
  }

  async createDelivery(
    id: string,
    subscriberId: string,
    channel: NotificationChannel,
  ): Promise<void> {
    await this.pool.query(
      `insert into notification_delivery (notification_id, subscriber_id, channel, status)
       values ($1, $2, $3, 'pending')
       on conflict (notification_id, subscriber_id, channel) do nothing`,
      [id, subscriberId, channel],
    )
  }

  async recordDelivered(
    id: string,
    subscriberId: string,
    channel: NotificationChannel,
  ): Promise<void> {
    await this.setStatus(id, subscriberId, channel, 'sent', null)
  }

  // Not a failure. A preference suppressing a channel is the system working, and logging it as a
  // failure sends somebody looking for an outage that is not there.
  async recordSkipped(
    id: string,
    subscriberId: string,
    channel: NotificationChannel,
    reason: string,
  ): Promise<void> {
    await this.setStatus(id, subscriberId, channel, 'skipped', reason)
  }

  async recordFailure(
    id: string,
    subscriberId: string,
    channel: NotificationChannel,
    nowIso: string,
    error: string,
  ): Promise<void> {
    await this.pool.query(
      `update notification_delivery
          set attempts = attempts + 1,
              last_error = $5,
              updated_at = now(),
              status = case when attempts + 1 >= $6 then 'failed' else 'pending' end,
              next_attempt_at = case
                when attempts + 1 >= $6 then null
                else $4::timestamptz + ($7::bigint * power(2, attempts)) * interval '1 millisecond'
              end
        where notification_id = $1 and subscriber_id = $2 and channel = $3`,
      [id, subscriberId, channel, nowIso, error, MAX_ATTEMPTS, BASE_BACKOFF_MS],
    )
  }

  async appendExecutionDetail(input: {
    notificationId: string
    deliveryId?: string
    subscriberId: string
    channel: NotificationChannel
    status: ExecutionStatus
    detail: string
    isRetry?: boolean
    raw?: string
  }): Promise<void> {
    await this.pool.query(
      `insert into notification_execution_detail
         (notification_id, delivery_id, subscriber_id, channel, status, detail, is_retry, raw)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        input.notificationId,
        input.deliveryId ?? null,
        input.subscriberId,
        input.channel,
        input.status,
        input.detail,
        input.isRetry ?? false,
        input.raw ?? null,
      ],
    )
  }

  // Delivery rows only. The execution log is deliberately untouched — it is the record that has to
  // outlive the buffer.
  async pruneDeliveries(beforeIso: string): Promise<number> {
    const res = await this.pool.query(
      `delete from notification_delivery
        where status <> 'pending' and updated_at < $1::timestamptz`,
      [beforeIso],
    )
    return res.rowCount ?? 0
  }

  // Settled notifications: expanded, created before the cutoff, and with no delivery still pending
  // (terminal deliveries older than their own 7-day buffer are already gone; cascade removes the
  // rest, plus inbox messages). Deleting a row frees its dedupe_key, so the cutoff must stay well
  // beyond any producer's re-publish horizon.
  async pruneSettled(beforeIso: string): Promise<number> {
    const res = await this.pool.query(
      `delete from notification n
        where n.expanded_at is not null and n.created_at < $1::timestamptz
          and not exists (
            select 1 from notification_delivery d
             where d.notification_id = n.id and d.status = 'pending')
          and not exists (
            select 1 from notification_message m
             where m.notification_id = n.id and not m.read and not m.archived)`,
      [beforeIso],
    )
    return res.rowCount ?? 0
  }

  private async setStatus(
    id: string,
    subscriberId: string,
    channel: NotificationChannel,
    status: string,
    reason: string | null,
  ): Promise<void> {
    await this.pool.query(
      `update notification_delivery
          set status = $4, last_error = $5, next_attempt_at = null, updated_at = now()
        where notification_id = $1 and subscriber_id = $2 and channel = $3`,
      [id, subscriberId, channel, status, reason],
    )
  }
}
