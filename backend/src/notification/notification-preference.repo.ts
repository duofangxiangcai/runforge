import { ConflictException, Inject, Injectable } from '@nestjs/common'
import { Pool } from 'pg'
import { PG_POOL } from '../core/db/database.module'
import { KIND_DEFAULTS } from './kind-defaults'
import type { NotificationKind, Preference } from './notification.model'
import { resolvePreference, type PreferenceLevels } from './preference-resolution'

// What to show a person who has never read the interface spec — presentation only, kept beside the
// repository that serves the preferences page rather than in kind-defaults.ts, which Task 5 already
// completed and which the drain reads for channels/readOnly, never for display text.
const KIND_TITLES: Record<NotificationKind, string> = {
  'approval.overdue': 'Approval overdue',
  'approval.escalated': 'Approval escalated',
  'docs.draft.abandoned': 'Abandoned draft',
  'announcement.broadcast': 'Announcements',
  'station0.gate.opened': 'Station 0 gate opened',
  'station0.gate.stalled': 'Station 0 gate stalled',
  'approval.requested': 'Approval requested',
  'approval.cc': 'Copied on an approval',
  'approval.reassigned': 'Approval reassigned',
  'jobrun.blocked': 'Job run blocked',
  'manual.station.waiting': 'Manual station waiting',
  'manual.claim.revoked': 'Manual station claim revoked',
  'gate.waiting': 'Human gate waiting',
  'jobrun.suspended': 'Job run suspended',
  'escalation.awaiting-answer': 'Question awaiting your answer',
  'production.alert': 'Production alert',
  'kb.freshness': 'Knowledge freshness',
  'signal.alert': 'Signal alert',
  'jobrun.suspended.stalled': 'Suspended run waiting',
  'infrastructure.outage': 'Infrastructure outage',
  'ci.verdict.alert': 'CI verdict alert',
  'workflow.notice': 'Workflow notice',
}

// A caller may submit only the fields it changed — `PreferenceInput` in the interface spec —
// omitted fields are left exactly as stored.
export interface PreferenceInput {
  all?: { enabled?: boolean }
  channels?: {
    inbox?: { enabled?: boolean }
    teams?: { enabled?: boolean }
  }
}

export interface KindPreference {
  kind: NotificationKind
  title: string
  preference: Preference
}

export interface ResolvedPreferences {
  global: Preference
  kinds: KindPreference[]
}

// Minimal on purpose: only the read the drain needs (`levelsFor`). Task 6 completes this repo with
// the write paths the preference endpoints use. `workflowResource` is never read here — the drain
// takes the kind's default straight from KIND_DEFAULTS, not from a stored row.
@Injectable()
export class NotificationPreferenceRepo {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async levelsFor(subscriberId: string, kind: NotificationKind): Promise<PreferenceLevels> {
    const { rows } = await this.pool.query(
      `select level, preferences
         from notification_preference
        where (level = 'subscriber_global' and subscriber_id = $1)
           or (level = 'subscriber_workflow' and subscriber_id = $1 and kind = $2)`,
      [subscriberId, kind],
    )
    const levels: PreferenceLevels = {}
    for (const row of rows) {
      if (row.level === 'subscriber_global') levels.subscriberGlobal = row.preferences
      if (row.level === 'subscriber_workflow') levels.subscriberWorkflow = row.preferences
    }
    return levels
  }

  // Every kind, resolved for the preferences page, plus the caller's own resolved global setting.
  // One query for every stored row this subscriber has (both levels at once), because the page shows
  // every kind together and a query per kind would be one round trip per row on the page.
  async listResolved(subscriberId: string): Promise<ResolvedPreferences> {
    const { rows } = await this.pool.query(
      `select level, kind, preferences
         from notification_preference
        where (level = 'subscriber_global' and subscriber_id = $1)
           or (level = 'subscriber_workflow' and subscriber_id = $1)`,
      [subscriberId],
    )
    let subscriberGlobal: Preference | undefined
    const byKind = new Map<string, Preference>()
    for (const row of rows) {
      if (row.level === 'subscriber_global') subscriberGlobal = row.preferences
      else if (row.level === 'subscriber_workflow' && row.kind)
        byKind.set(row.kind, row.preferences)
    }

    const global = resolvePreference({ subscriberGlobal })
    const kinds = (Object.keys(KIND_DEFAULTS) as NotificationKind[]).map((kind) => ({
      kind,
      title: KIND_TITLES[kind],
      preference: resolvePreference({
        workflowResource: KIND_DEFAULTS[kind].preference,
        subscriberGlobal,
        subscriberWorkflow: byKind.get(kind),
      }),
    }))
    return { global, kinds }
  }

  // Writes the caller's own preference at one level: `kind === null` is the global (blanket) setting,
  // a `NotificationKind` is that kind's own override. Refuses a kind whose KIND_DEFAULTS entry is
  // `readOnly` with a 409 — refused rather than ignored, because silently discarding the change would
  // leave the person believing they had switched something off (openapi route description).
  //
  // Read-modify-write: `patch` is partial, so the stored row (or the all-enabled default when there
  // is none yet) is read first and only the fields `patch` actually carries are replaced.
  async upsert(
    subscriberId: string,
    kind: NotificationKind | null,
    patch: PreferenceInput,
    updatedBy: string,
  ): Promise<void> {
    if (kind !== null && KIND_DEFAULTS[kind].preference.all.readOnly) {
      throw new ConflictException(`"${kind}" is read-only and cannot be changed`)
    }
    const level = kind === null ? 'subscriber_global' : 'subscriber_workflow'
    const current = await this.currentRow(subscriberId, level, kind)
    const merged = mergePreference(current, patch)
    await this.pool.query(
      `insert into notification_preference (level, subscriber_id, kind, preferences, updated_by)
       values ($1, $2, $3, $4, $5)
       on conflict (level, coalesce(subscriber_id, ''), coalesce(kind, ''))
       do update set preferences = excluded.preferences, updated_by = excluded.updated_by, updated_at = now()`,
      [level, subscriberId, kind, JSON.stringify(merged), updatedBy],
    )
  }

  private async currentRow(
    subscriberId: string,
    level: 'subscriber_global' | 'subscriber_workflow',
    kind: NotificationKind | null,
  ): Promise<Preference | undefined> {
    const { rows } = await this.pool.query(
      kind === null
        ? `select preferences from notification_preference where level = $1 and subscriber_id = $2`
        : `select preferences from notification_preference
             where level = $1 and subscriber_id = $2 and kind = $3`,
      kind === null ? [level, subscriberId] : [level, subscriberId, kind],
    )
    return rows[0]?.preferences
  }
}

const DEFAULT_STORED: Preference = { all: { enabled: true, readOnly: false }, channels: {} }

// `readOnly` is never written at a subscriber level — only `workflowResource` (kind-defaults.ts) may
// set it (preference-resolution.ts's own comment on `PreferenceLevels.workflowResource`), so a merged
// row always carries `readOnly: false` regardless of what a caller sends; the interface spec already
// excludes `readOnly` from `PreferenceInput`'s own shape.
function mergePreference(current: Preference | undefined, patch: PreferenceInput): Preference {
  const base = current ?? DEFAULT_STORED
  return {
    all: { enabled: patch.all?.enabled ?? base.all.enabled, readOnly: false },
    channels: {
      ...base.channels,
      ...(patch.channels?.inbox
        ? {
            inbox: {
              enabled: patch.channels.inbox.enabled ?? base.channels.inbox?.enabled ?? true,
            },
          }
        : {}),
      ...(patch.channels?.teams
        ? {
            teams: {
              enabled: patch.channels.teams.enabled ?? base.channels.teams?.enabled ?? true,
            },
          }
        : {}),
    },
  }
}
