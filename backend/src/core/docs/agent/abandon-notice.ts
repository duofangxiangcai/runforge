// The report `UC-KNOW-10`'s third scenario owes a person: "When the harness ends the life of that
// draft / Then the harness reports the end of the draft to a person / And the knowledge base holds
// no record of the change".
//
// **This port has two sides, and the read side is the point.** An audit row is a record, not a
// report: it says afterwards that something happened, to whoever goes looking. The scenario asks for
// a report TO a person, so the notice has to be retrievable by the person it is about, which is what
// `inboxOf` is. A write-only port would be an audit row wearing another name, and the claim over it
// would prove that a spy was called rather than that anybody can read the thing.
//
// The notice is retrievable NOW. The GET route that serves an inbox is the controller task's, the
// page that renders it is `WP-39.10`'s, and neither changes this shape.
//
// The owner is the run's `requestedBy`. On the MCP lane that is the signed-in developer (WP-41.19),
// so the notice reaches the person who asked; an unsigned session cannot open a run at all.

import { Logger } from '@nestjs/common'
import type { NotificationPort } from '../../../notification/notification.port'
import { principalOf } from '../../identity/principal'
import { errorMessage } from '../../util/error-message'

// Which of the two waits ended. One expiry answers two questions, and the reader of the notice is
// owed the difference: a question nobody answered is a conversation to restart, a draft nobody
// authorized is a decision that was never made, and a run that was waiting on neither simply went
// quiet mid-work.
export type AbandonReason = 'question-unanswered' | 'draft-unauthorized' | 'request-abandoned'

export interface AbandonNoticeInput {
  // The run this ends, and the key the inbox holds it under: one run ends once.
  run: string
  username: string
  wiki: string
  reason: AbandonReason
  // What the person asked for, so the notice reads as their own request coming back to them rather
  // than as an identifier they have to look up.
  userPrompt: string
  // Present only when a chain was open. The chain is already gone when the notice is written, so
  // these two are what the end REFERS to and never a handle to act on.
  chain?: string
  draft?: string
}

export interface AbandonNotice extends AbandonNoticeInput {
  at: string
}

export interface AbandonNoticePort {
  notify(notice: AbandonNoticeInput): Promise<AbandonNotice>
  inboxOf(username: string): Promise<AbandonNotice[]>
}

export const ABANDON_NOTICES = Symbol('ABANDON_NOTICES')

// What each reason reads as in the unified notification centre's subject line (WP-40.10). Kept
// beside the reason it describes rather than in the notification module, since the wording is about
// what a doc-agent run ending means, not about notifications in general.
const REASON_SUMMARY: Record<AbandonReason, string> = {
  'question-unanswered': 'nobody answered the question it was waiting on',
  'draft-unauthorized': 'its draft was never authorized',
  'request-abandoned': 'it went quiet; nothing else was waiting on it either',
}

export class InMemoryAbandonNotices implements AbandonNoticePort {
  // Keyed by the RUN and not appended to a list, which is what makes a retried sweep safe: a sweep
  // that wrote the notice and then failed to close the run writes the same notice again on its next
  // pass, and the inbox holds one entry rather than a growing pile of the same ending.
  private readonly byRun = new Map<string, AbandonNotice>()
  private readonly nowMs: () => number
  // Optional, and additive rather than a replacement for `byRun`: `doc-agent.controller.ts`'s
  // `GET /docs-agent/notices` still reads this class through `inboxOf` for its own structured
  // detail (run/wiki/chain/draft), which the notification centre's `NotificationEvent` (title +
  // summary strings only) cannot carry, and that route is outside this task. `notify()` now ALSO
  // publishes through the notification centre, so the SAME ending also surfaces in the unified
  // inbox/bell — the connection WP-40.10 exists to make.
  private readonly notifications?: NotificationPort
  private readonly logger = new Logger(InMemoryAbandonNotices.name)

  constructor(opts: { now?: () => number; notifications?: NotificationPort } = {}) {
    this.nowMs = opts.now ?? (() => Date.now())
    this.notifications = opts.notifications
  }

  async notify(notice: AbandonNoticeInput): Promise<AbandonNotice> {
    const written: AbandonNotice = { ...notice, at: new Date(this.nowMs()).toISOString() }
    this.byRun.set(notice.run, written)
    if (this.notifications) {
      await publishAbandonNotice(this.notifications, written, this.logger)
    }
    return { ...written }
  }

  // Copies, for the reason the stores hand out copies: a reader that edited what it got would
  // change what the next reader sees.
  async inboxOf(username: string): Promise<AbandonNotice[]> {
    return [...this.byRun.values()]
      .filter((notice) => notice.username === username)
      .map((notice) => ({ ...notice }))
  }
}

// Publishes the notice through the notification centre, for both stores. Keyed by the RUN, the same
// idempotency key the stores use: a retried sweep calls `notify` again for the same run, and the
// outbox's own `on conflict (dedupe_key) do nothing` (notification.repo.ts) absorbs the repeat.
export async function publishAbandonNotice(
  notifications: NotificationPort,
  notice: AbandonNotice,
  logger: Logger,
): Promise<void> {
  try {
    await notifications.publish({
      kind: 'docs.draft.abandoned',
      dedupeKey: `docs.draft.abandoned:${notice.run}`,
      // Scheme-qualified, through the authority rather than by hand. A bare username is not a
      // principal anywhere in this repository: `principal.ts` says a schemeless value NEVER
      // matches, and the notification centre's resolver follows it, so this used to reach nobody.
      audience: { kind: 'principal', principal: principalOf('user', notice.username) },
      subject: {
        title: 'Documentation request ended',
        summary: `"${notice.userPrompt}" ended without you: ${REASON_SUMMARY[notice.reason]}.`,
      },
      // No page to reopen: run/chain/draft are already gone by the time this notice is written
      // (this file's own header comment), so there is nothing left for a link to point at.
      link: null,
      severity: 'info',
    })
  } catch (err) {
    // stall.ts's rule applies here too: nothing about sending a notification may affect the
    // action. The notice itself is already stored; a publish failure is logged and dropped.
    logger.warn(
      `Could not publish the abandon notice for run ${notice.run}: ` + `${errorMessage(err)}`,
    )
  }
}
