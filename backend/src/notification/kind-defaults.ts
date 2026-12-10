import type { NotificationChannel, NotificationKind, Preference } from './notification.model'

const configurable = (): Preference => ({ all: { enabled: true, readOnly: false }, channels: {} })
// readOnly: a person cannot switch this off. Approval timeouts are the case the flag exists for —
// silencing them is discovered by missing an approval.
const critical = (): Preference => ({ all: { enabled: true, readOnly: true }, channels: {} })

// A total record rather than a lookup with a fallback: adding a NotificationKind must fail to
// compile until its channels and its default preference are decided, because a silent default sends
// a new event to the wrong place and nothing reports it.
export const KIND_DEFAULTS: Record<
  NotificationKind,
  { channels: NotificationChannel[]; preference: Preference }
> = {
  'approval.overdue': { channels: ['inbox', 'teams'], preference: critical() },
  'approval.escalated': { channels: ['inbox', 'teams'], preference: critical() },
  // Inbox only. One person's own business; broadcasting it to a team channel adds noise, and noise
  // is how a notification system stops being read.
  'docs.draft.abandoned': { channels: ['inbox'], preference: configurable() },
  'announcement.broadcast': { channels: ['inbox', 'teams'], preference: configurable() },
  // The spec acceptance gate: a person must decide before the work order moves. Inbox and Teams, and
  // not silenceable, since developer ruling 2026-10-13 (every point where a person must act is
  // pushed; docs/superpowers/specs/2026-10-13-action-push-notifications-design.md). Until then it
  // was inbox only and configurable, as "one work order at one gate is not team-channel news".
  'station0.gate.opened': { channels: ['inbox', 'teams'], preference: critical() },
  // Not silenceable, for the reason approval.overdue is not: a stalled review is discovered by
  // missing it.
  'station0.gate.stalled': { channels: ['inbox', 'teams'], preference: critical() },
  // The workflow's personal queue: an approval waiting on you, one you were copied on, one moved to
  // or away from you, a manual station you had claimed taken back. Inbox only and silenceable, for
  // the reason `station0.gate.opened` is — each is one person's own business, and the overdue and
  // escalated kinds above are the unsilenceable backstop when one of these is ignored.
  'approval.requested': { channels: ['inbox'], preference: configurable() },
  'approval.cc': { channels: ['inbox'], preference: configurable() },
  'approval.reassigned': { channels: ['inbox'], preference: configurable() },
  'manual.claim.revoked': { channels: ['inbox'], preference: configurable() },
  // Addressed to a role (`WORKFLOW_ALERT_ROLE`), not to a person: a manual station opens unclaimed,
  // so there is nobody else to ask yet. Inbox only, like the station 0 gate opening it mirrors.
  'manual.station.waiting': { channels: ['inbox'], preference: configurable() },
  // Also addressed to `WORKFLOW_ALERT_ROLE`: a job run carries no owner, so the role is the only
  // audience there is. Teams as well, because a blocked run stops the whole line for its ticket and
  // is the same kind of news as a stalled gate — but silenceable, since a person in the role who
  // does not handle blocks has a legitimate reason to switch it off.
  'jobrun.blocked': { channels: ['inbox', 'teams'], preference: configurable() },
  // Developer ruling 2026-10-13: every workflow point where a person must act is pushed, and none of
  // these can be switched off, for the reason approval.overdue cannot — each is discovered by
  // missing it. A run waiting at a human gate (`human_review`, `release_gate`), a run that arrived
  // in `suspended` for any reason, a level 4 question waiting for its answer, and a production
  // alert bound to a release.
  'gate.waiting': { channels: ['inbox', 'teams'], preference: critical() },
  'jobrun.suspended': { channels: ['inbox', 'teams'], preference: critical() },
  'escalation.awaiting-answer': { channels: ['inbox', 'teams'], preference: critical() },
  'production.alert': { channels: ['inbox', 'teams'], preference: critical() },
  // The knowledge-base owner's list of pages that may be out of date, and of code references that
  // no longer exist. Inbox only and silenceable: it is one person's own business, and the audit row
  // of every scan run is the record that it ran.
  'kb.freshness': { channels: ['inbox'], preference: configurable() },
  // A signal rule fired (backend/src/ai-ops/alerts). Addressed to the station's owner of record, or
  // the alert role. Pushed and not silenceable, like gate.waiting: an alert nobody reads is the
  // monitoring gap UC-OPS-7 rules out. Volume is bounded by the dedupe key (once per rule, label set
  // and recipient per UTC day).
  'signal.alert': { channels: ['inbox', 'teams'], preference: critical() },
  // A suspended run nobody picked up within the stall window (UC-PANEL-9 and the ruling that every
  // suspension is watched). Not silenceable, for the reason station0.gate.stalled is not.
  'jobrun.suspended.stalled': { channels: ['inbox', 'teams'], preference: critical() },
  // Route-speed A11: the database or the substrate unreachable past `HARNESS_OUTAGE_ALERT_MINUTES`,
  // and its recovery, addressed to `WORKFLOW_ALERT_ROLE`. Not silenceable, for the reason
  // `production.alert` is not: every run waits on it and an outage is discovered by missing it.
  'infrastructure.outage': { channels: ['inbox', 'teams'], preference: critical() },
  // The CI observer's notices (design record 2026-11-16-product-ci-verdict-design.md): a pipeline
  // that failed for a reason other than the change, a verdict nobody could reach, the model-call cap,
  // a silent observer. Addressed to `WORKFLOW_ALERT_ROLE` (and a merged run's station owner); not
  // silenceable, since the line waits on a person for every one of them.
  'ci.verdict.alert': { channels: ['inbox', 'teams'], preference: critical() },
  // EXT NotifyPort's in-app channel (EXT §2.3, G-EXT-2): inbox only until a channel is chosen.
  'workflow.notice': { channels: ['inbox'], preference: configurable() },
}
