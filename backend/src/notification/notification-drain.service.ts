import { runsWorkerDrivers } from '../core/app-role'
import { Injectable, Logger } from '@nestjs/common'
import { AuditStore } from '../core/audit/audit.store'
import { UsersService } from '../users/users.service'
import { SweepLock } from '../core/db/sweep-lock'
import { describeAudience, resolveAudience } from './audience-resolution'
import { KIND_DEFAULTS } from './kind-defaults'
import { NotificationMessageRepo } from './notification-message.repo'
import { NotificationPreferenceRepo } from './notification-preference.repo'
import {
  CHANNEL_DELIVERY_SUBSCRIBER_ID,
  CHANNEL_SCOPE,
  type NotificationChannel,
} from './notification.model'
import { NotificationRepo, type DueNotification, type ExistingDelivery } from './notification.repo'
import { channelEnabled, resolvePreference } from './preference-resolution'
import { TeamsSender } from './teams.sender'
import { errorMessage } from '../core/util/error-message'

// Bounded per pass for the reason approval-timeout.service.ts bounds its own: a backlog must not
// hold the lock into the next tick. The remainder is picked up next pass, oldest first.
const MAX_PER_PASS = 50
const DELIVERY_RETENTION_DAYS = 7
const NOTIFICATION_RETENTION_DAYS = 30

@Injectable()
export class NotificationDrainService {
  private readonly logger = new Logger(NotificationDrainService.name)

  constructor(
    private readonly repo: NotificationRepo,
    private readonly messages: NotificationMessageRepo,
    private readonly teams: TeamsSender,
    private readonly preferences: NotificationPreferenceRepo,
    private readonly users: UsersService,
    private readonly audit: AuditStore,
    private readonly lock: SweepLock,
  ) {}

  private soonRunning = false
  private soonAgain = false

  /**
   * Drain promptly after a publish instead of waiting for the sweep tick. Coalesced: a burst of
   * publishes costs one pass, plus one more if something was published while a pass was running.
   * Still under `drain()`'s advisory lock; the sweep-tick drain stays as the backstop (it also
   * covers a row published inside a still-open transaction, which this pass cannot see yet).
   */
  drainSoon(): void {
    if (!runsWorkerDrivers()) return // the worker's sweep tick drains (APP_ROLE, core/app-role.ts)
    if (this.soonRunning) {
      this.soonAgain = true
      return
    }
    this.soonRunning = true
    setTimeout(() => void this.runSoon(), 0)
  }

  private async runSoon(): Promise<void> {
    do {
      this.soonAgain = false
      try {
        await this.drain(new Date().toISOString())
      } catch (err) {
        this.logger.warn(`Prompt notification drain rejected: ${describe(err)}`)
      }
    } while (this.soonAgain)
    this.soonRunning = false
  }

  /**
   * One drain pass. `nowIso` is supplied by the caller — this class has no clock of its own, the
   * discipline ApprovalTimeoutService keeps.
   *
   * Three counts, not one: delivered, skipped and failed are orthogonal outcomes, and a pass is
   * routinely all three at once.
   */
  async drain(nowIso: string): Promise<{ delivered: number; skipped: number; failed: number }> {
    if (!(await this.lock.tryAcquire())) {
      // Another replica is draining. Not an error, and not something to wait for.
      return { delivered: 0, skipped: 0, failed: 0 }
    }
    try {
      const due = await this.repo.claimDue(nowIso, MAX_PER_PASS)
      if (due.length === 0) return { delivered: 0, skipped: 0, failed: 0 }

      // Read once per pass, not once per notification: one list answers every row.
      const users = await this.users.findAll()

      let delivered = 0
      let skipped = 0
      let failed = 0
      for (const notification of due) {
        // One try/catch per notification, the way ApprovalTimeoutService takes one per visit: one
        // that cannot be handled must not stall every one left in this pass.
        try {
          const out = await this.expand(notification, users, nowIso)
          delivered += out.delivered
          skipped += out.skipped
          failed += out.failed
          // AFTER creating the deliveries, never before: marking first and then failing to create
          // any delivery would leave a notification neither expanded-and-pending nor eligible to be
          // picked up again — silently dropped. Marked inside this same try so a notification that
          // throws mid-expansion is retried next pass rather than marked done.
          //
          // Without this, claimDue's "never expanded" branch would fire again once
          // pruneDeliveries removes this notification's terminal delivery rows (seven days out),
          // and the drain would re-expand it — notifying every recipient again, and again every
          // prune interval, forever.
          await this.repo.markExpanded(notification.id)
        } catch (err) {
          this.logger.warn(`Notification ${notification.id} could not be handled: ${describe(err)}`)
        }
      }
      await this.repo.pruneDeliveries(daysBefore(nowIso, DELIVERY_RETENTION_DAYS))
      await this.repo.pruneSettled(daysBefore(nowIso, NOTIFICATION_RETENTION_DAYS))
      return { delivered, skipped, failed }
    } finally {
      // Released on every path, including a throw: a lock held by a crashed pass silences
      // notifications on every replica until the connection drops.
      await this.lock.release()
    }
  }

  private async expand(
    notification: DueNotification,
    users: Awaited<ReturnType<UsersService['findAll']>>,
    nowIso: string,
  ): Promise<DeliveryTally> {
    const recipients = resolveAudience(notification.audience, users)
    const { channels: kindChannels, preference: kindDefault } = KIND_DEFAULTS[notification.kind]
    // A per-event `channels` NARROWS the kind's own set, never widens it: the intersection, not the
    // event's list on its own, and never the union. A channel this leaves out was never addressed at
    // all — different from a channel a recipient's own preference suppresses, which still gets a
    // `skipped` delivery row below.
    const channels = notification.channels
      ? kindChannels.filter((channel) => notification.channels!.includes(channel))
      : kindChannels

    // What has already been attempted. `claimDue` returns a notification when ANY of its deliveries
    // is pending and due, so on a retry pass the recipients and channels below are the FULL set
    // again — re-running them would deliver a second time to everyone already `sent`. The inbox
    // insert is idempotent and hides it; a Teams post is not. So the state is read, never inferred,
    // which is the same rule `expanded_at` exists for one level up.
    const existing = await this.repo.listDeliveries(notification.id)
    const attempted = new Map<string, ExistingDelivery>()
    for (const row of existing) {
      attempted.set(deliveryKey(row.subscriberId, row.channel), row)
    }

    if (recipients.length === 0) {
      return this.expandEmptyAudience(notification, channels, existing, attempted.size === 0)
    }

    const pass: ExpandPass = {
      notification,
      nowIso,
      pending: pendingCheck(attempted, nowIso),
      tally: { delivered: 0, skipped: 0, failed: 0 },
    }
    const perRecipient = channels.filter((channel) => CHANNEL_SCOPE[channel] === 'recipient')
    const perNotification = channels.filter((channel) => CHANNEL_SCOPE[channel] === 'notification')
    // A shared channel is posted once, and only when SOMEBODY would have received it: an
    // announcement every single recipient has muted must not appear in the channel either. Tracked
    // while the per-recipient preferences are being read anyway, so it costs no extra query.
    const wantedByAnyone = new Set<NotificationChannel>()

    for (const subscriberId of recipients) {
      const levels = await this.preferences.levelsFor(subscriberId, notification.kind)
      const resolved = resolvePreference({ ...levels, workflowResource: kindDefault })

      for (const channel of perNotification) {
        if (channelEnabled(resolved, channel)) wantedByAnyone.add(channel)
      }

      for (const channel of perRecipient) {
        await this.deliverToRecipient(pass, subscriberId, channel, resolved)
      }
    }

    // ONE post per notification, outside the recipient loop. Teams is a channel, not a mailbox:
    // `teams.sender.ts` posts to a single shared webhook, so an announcement to eighty people used
    // to put eighty identical Adaptive Cards into the same conversation. The delivery row is filed
    // under CHANNEL_DELIVERY_SUBSCRIBER_ID, which makes `unique (notification_id, subscriber_id,
    // channel)` the thing that enforces "at most one card" — modelled, rather than deduplicated at
    // send time where a second code path could still slip past it.
    for (const channel of perNotification) {
      await this.deliverToChannel(pass, channel, wantedByAnyone.has(channel))
    }

    return pass.tally
  }

  private async expandEmptyAudience(
    notification: DueNotification,
    channels: readonly NotificationChannel[],
    existing: readonly ExistingDelivery[],
    firstPass: boolean,
  ): Promise<DeliveryTally> {
    const audience = describeAudience(notification.audience)
    // An audience that resolves to nobody writes no delivery row, no inbox item and no audit row,
    // which makes it indistinguishable from a notification that was never published — and that is
    // exactly what hid the principal-scheme defect. It costs one execution detail per addressed
    // channel to leave the log able to answer "why did this never arrive".
    //
    // Once, on the pass that first finds the audience empty. `attempted.size === 0` is what says
    // "first": an audience can also empty out LATER, between an earlier pass and a retry of the
    // delivery it created, and re-recording the same warning on every one of those passes buries
    // the log it exists to keep readable.
    if (firstPass) {
      for (const channel of channels) {
        await this.repo.appendExecutionDetail({
          notificationId: notification.id,
          subscriberId: CHANNEL_DELIVERY_SUBSCRIBER_ID,
          channel,
          status: 'warning',
          detail: `The audience ${audience} resolved to no recipients; nothing was delivered`,
        })
      }
      this.logger.warn(
        `Notification ${notification.id} (${notification.kind}) addressed ${audience}, ` +
          `which resolved to no recipients.`,
      )
    }

    // That LATER case needs closing, not just quietening. A delivery left `pending` with nobody
    // to deliver it to keeps matching `claimDue` on every single tick, forever, holding one of the
    // pass's MAX_PER_PASS slots against notifications that could still be delivered. Terminated as
    // `skipped` rather than `failed`: the audience emptying (a role unassigned, an account
    // archived) is the system reflecting a change somebody made, not an outage.
    let skipped = 0
    for (const row of existing) {
      if (row.status !== 'pending') continue
      await this.repo.recordSkipped(notification.id, row.subscriberId, row.channel, 'no-recipients')
      await this.repo.appendExecutionDetail({
        notificationId: notification.id,
        subscriberId: row.subscriberId,
        channel: row.channel,
        status: 'warning',
        detail: `The audience ${audience} no longer resolves to any recipient; the pending delivery was abandoned`,
      })
      skipped += 1
    }
    return { delivered: 0, skipped, failed: 0 }
  }

  private async deliverToRecipient(
    pass: ExpandPass,
    subscriberId: string,
    channel: NotificationChannel,
    resolved: ReturnType<typeof resolvePreference>,
  ): Promise<void> {
    const { notification, tally } = pass
    if (!pass.pending(subscriberId, channel)) return
    await this.repo.createDelivery(notification.id, subscriberId, channel)

    if (!channelEnabled(resolved, channel)) {
      // Skipped, not failed. The system is doing exactly what this person configured, and
      // recording it as a failure sends somebody looking for an outage that is not there.
      await this.repo.recordSkipped(notification.id, subscriberId, channel, 'preference')
      await this.repo.appendExecutionDetail({
        notificationId: notification.id,
        subscriberId,
        channel,
        status: 'success',
        detail: 'Suppressed by the recipient preference',
      })
      tally.skipped += 1
      return
    }

    try {
      // The inbox is the only per-recipient channel there is — CHANNEL_SCOPE is what says so,
      // and a channel added later has to declare which kind it is before it reaches this loop.
      await this.messages.create({ notificationId: notification.id, subscriberId })
      await this.repo.recordDelivered(notification.id, subscriberId, channel)
      await this.repo.appendExecutionDetail({
        notificationId: notification.id,
        subscriberId,
        channel,
        status: 'success',
        detail: 'Delivered',
      })
      tally.delivered += 1
    } catch (err) {
      await this.recordChannelFailure(notification, subscriberId, channel, pass.nowIso, err)
      tally.failed += 1
    }
  }

  private async deliverToChannel(
    pass: ExpandPass,
    channel: NotificationChannel,
    wanted: boolean,
  ): Promise<void> {
    const { notification, tally } = pass
    if (!pass.pending(CHANNEL_DELIVERY_SUBSCRIBER_ID, channel)) return
    await this.repo.createDelivery(notification.id, CHANNEL_DELIVERY_SUBSCRIBER_ID, channel)

    if (!wanted) {
      await this.repo.recordSkipped(
        notification.id,
        CHANNEL_DELIVERY_SUBSCRIBER_ID,
        channel,
        'preference',
      )
      await this.repo.appendExecutionDetail({
        notificationId: notification.id,
        subscriberId: CHANNEL_DELIVERY_SUBSCRIBER_ID,
        channel,
        status: 'success',
        detail: 'Suppressed: every recipient has this channel switched off',
      })
      tally.skipped += 1
      return
    }

    // Not configured is not an outage. Without this, a deployment that never set up the Power
    // Automate flow records a failure plus six retries over two and a half hours plus an audit
    // row for every single notification — the `skipped` versus `failed` distinction, used for the
    // case it was written for. `skipped` is terminal, so it is not retried either.
    if (channel === 'teams' && !this.teams.isConfigured()) {
      await this.repo.recordSkipped(
        notification.id,
        CHANNEL_DELIVERY_SUBSCRIBER_ID,
        channel,
        'not-configured',
      )
      await this.repo.appendExecutionDetail({
        notificationId: notification.id,
        subscriberId: CHANNEL_DELIVERY_SUBSCRIBER_ID,
        channel,
        status: 'warning',
        detail: 'The Teams channel is not configured for this deployment',
      })
      tally.skipped += 1
      return
    }

    try {
      // An empty-string link resolves against the Teams base URL to the site root, which would
      // produce a button pointing at the home page; `null` correctly produces a card with no
      // button. Normalised here so the sender only ever has to reason about the two cases it
      // already handles.
      await this.teams.send(notification.subject, notification.link || null)
      await this.repo.recordDelivered(notification.id, CHANNEL_DELIVERY_SUBSCRIBER_ID, channel)
      await this.repo.appendExecutionDetail({
        notificationId: notification.id,
        subscriberId: CHANNEL_DELIVERY_SUBSCRIBER_ID,
        channel,
        status: 'success',
        detail: 'Delivered',
      })
      tally.delivered += 1
    } catch (err) {
      await this.recordChannelFailure(
        notification,
        CHANNEL_DELIVERY_SUBSCRIBER_ID,
        channel,
        pass.nowIso,
        err,
      )
      tally.failed += 1
    }
  }

  // One failure path for both delivery scopes: the delivery row, the retained execution detail and
  // the audit row always travel together, and a second copy of that sequence is how two of them
  // drift apart.
  private async recordChannelFailure(
    notification: DueNotification,
    subscriberId: string,
    channel: NotificationChannel,
    nowIso: string,
    err: unknown,
  ): Promise<void> {
    const reason = describe(err)
    await this.repo.recordFailure(notification.id, subscriberId, channel, nowIso, reason)
    await this.repo.appendExecutionDetail({
      notificationId: notification.id,
      subscriberId,
      channel,
      status: 'failed',
      detail: reason,
      isRetry: true,
    })
    // AuditStore.append is synchronous — it returns the entry, not a promise.
    // 'connector': the axis names which side of the gateway produced the call, not which feature
    // did — this is a backend-side write, not an agent run.
    this.audit.append({
      action: 'notification.delivery.failed',
      actor: 'system',
      target: `${notification.kind}:${channel}`,
      outcome: 'error',
      axis: 'connector',
      detail: { notificationId: notification.id, subscriberId, channel, reason },
    })
  }
}

function deliveryKey(subscriberId: string, channel: NotificationChannel): string {
  return `${subscriberId}\u0000${channel}`
}

function describe(err: unknown): string {
  return errorMessage(err)
}

function daysBefore(nowIso: string, days: number): string {
  return new Date(Date.parse(nowIso) - days * 24 * 60 * 60 * 1000).toISOString()
}

interface DeliveryTally {
  delivered: number
  skipped: number
  failed: number
}

// The state one `expand` pass shares with its per-delivery steps.
interface ExpandPass {
  notification: DueNotification
  nowIso: string
  pending: (subscriberId: string, channel: NotificationChannel) => boolean
  tally: DeliveryTally
}

// Absent means never created, so attempt it. `sent`, `skipped`, `failed` and `canceled` are
// terminal and are never re-attempted. `pending` is attempted only once its own backoff has
// expired: `claimDue` brings a notification into the pass when ANY ONE of its deliveries is due,
// so without this predicate the due one drags its backed-off siblings along and retries them
// ahead of schedule — a channel that failed on attempt three would be retried on attempt two's
// interval, burning its six attempts in a fraction of the two and a half hours they cover.
function pendingCheck(
  attempted: ReadonlyMap<string, ExistingDelivery>,
  nowIso: string,
): (subscriberId: string, channel: NotificationChannel) => boolean {
  return (subscriberId, channel) => {
    const row = attempted.get(deliveryKey(subscriberId, channel))
    if (row === undefined) return true
    if (row.status !== 'pending') return false
    return row.nextAttemptAt === null || Date.parse(row.nextAttemptAt) <= Date.parse(nowIso)
  }
}
