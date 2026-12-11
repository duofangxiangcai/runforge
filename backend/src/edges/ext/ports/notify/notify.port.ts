import type { NotificationPort } from '../../../../notification/notification.port'
import type { NotificationAudience } from '../../../../notification/notification.model'
import { spec } from '../port-support'
import type {
  CallContext,
  ExtFailureReason,
  FailureEvidence,
  OutboundWrapper,
  Principal,
} from '../types'

// NotifyPort (EXT §2.3; channel ruled open, G-EXT-2). Contract any channel adapter honours:
// delivered | transient (the drainer retries, 5 min doubling) | permanent (one failure row).
// HLT's direct sender targets the same adapter.

export interface NotifyMessage {
  audience: Principal[]
  subject: string
  body: string
  dedupeKey: string // = the outbox idem_key
  link?: string
}

export type NotifyResult =
  | { kind: 'delivered'; channelMessageId?: string }
  | { kind: 'transient'; evidence: FailureEvidence }
  | { kind: 'permanent'; reason: ExtFailureReason; evidence: FailureEvidence }

export interface NotifyPort {
  deliver(msg: NotifyMessage, ctx: CallContext): Promise<NotifyResult>
}

export const NOTIFY_PORT = Symbol('NOTIFY_PORT')

// The site-local channel: the workbench inbox (notification module). It honours dedupeKey (unique
// per notification row), so a retried delivery is not shown twice. One row per audience principal.
export class InboxNotifyAdapter implements NotifyPort {
  constructor(
    private readonly inbox: NotificationPort,
    private readonly w: OutboundWrapper,
  ) {}

  async deliver(msg: NotifyMessage, ctx: CallContext): Promise<NotifyResult> {
    const audiences: NotificationAudience[] = msg.audience.map((principal) =>
      principal.startsWith('role:')
        ? { kind: 'role', role: principal.slice('role:'.length) }
        : { kind: 'principal', principal },
    )
    if (audiences.length === 0) {
      // ENG/EXT.drain substitute AccountRole Admin for an empty audience before calling (E8).
      return {
        kind: 'permanent',
        reason: 'core/external:malformed',
        evidence: {
          subject: 'notify',
          op: 'deliver',
          error: 'empty audience',
          tries: 0,
          at: new Date().toISOString() as FailureEvidence['at'],
        },
      }
    }
    const r = await this.w.call(
      spec('notify', 'deliver', 'write', async () => {
        for (const [i, audience] of audiences.entries()) {
          await this.inbox.publish({
            kind: 'workflow.notice',
            dedupeKey: `${msg.dedupeKey}:${msg.audience[i]}`,
            audience,
            subject: { title: msg.subject, summary: msg.body },
            link: msg.link ?? null,
          })
        }
        return { ok: true, value: msg.dedupeKey }
      }),
      ctx,
    )
    if (r.ok) return { kind: 'delivered', channelMessageId: r.value }
    const permanent =
      r.reason === 'core/external:malformed' || r.reason === 'core/external:credential-rejected'
    return permanent
      ? { kind: 'permanent', reason: r.reason, evidence: r.evidence }
      : { kind: 'transient', evidence: r.evidence }
  }
}
