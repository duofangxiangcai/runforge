// HLT §4.2: one routing row and one runbook per AlertCause (inv 6). Mirrored into table `alert_cause`
// at boot. The union is closed: a cause any component raises must be added here first.

export type AlertAudience =
  | 'operations'
  | 'admin'
  | 'connector-owner'
  | 'operations+plugin-owner'
  | 'agent-owner+admin'

export interface AlertCauseRow {
  audience: AlertAudience
  threshold: string
  runbook: string // under docs/runbooks/
}

export const ALERT_CAUSES = {
  outage: { audience: 'operations', threshold: '10 min', runbook: 'outage.md' },
  'credential-rejected': {
    audience: 'operations',
    threshold: 'immediate',
    runbook: 'credential-rejected.md',
  },
  'read-failed': { audience: 'operations', threshold: '3 consecutive', runbook: 'read-failed.md' },
  'quota-exhausted': {
    audience: 'operations',
    threshold: 'immediate',
    runbook: 'quota-exhausted.md',
  },
  'quota-warning': {
    audience: 'operations',
    threshold: 'once a day',
    runbook: 'quota-exhausted.md#warning',
  },
  'capacity-unreadable': { audience: 'operations', threshold: 'once', runbook: 'capacity.md' },
  'version-quarantined': { audience: 'admin', threshold: 'immediate', runbook: 'quarantine.md' },
  'disk-high': { audience: 'operations', threshold: '85 %', runbook: 'disk.md' },
  'quota-high': { audience: 'operations', threshold: '85 %', runbook: 'disk.md' },
  'backup-failed': { audience: 'operations', threshold: 'no dump in 26 h', runbook: 'backup.md' },
  'backup-missing': { audience: 'operations', threshold: 'no dump in 26 h', runbook: 'backup.md' },
  'drill-failed': { audience: 'operations', threshold: 'failed', runbook: 'backup.md#drill' },
  'drill-stale': { audience: 'operations', threshold: '> 35 days', runbook: 'backup.md#drill' },
  'artifact-lost': {
    audience: 'operations',
    threshold: 'any stored file missing',
    runbook: 'disk.md#lost',
  },
  'reclaim-failing': { audience: 'operations', threshold: '3 ticks', runbook: 'disk.md#reclaim' },
  'outbox-stuck': {
    audience: 'operations',
    threshold: 'oldest pending > 30 min',
    runbook: 'outbox.md',
  },
  'loop-stalled': { audience: 'operations', threshold: '3x interval', runbook: 'loops.md' },
  'webhook-auth-failing': { audience: 'admin', threshold: '10 in 10 min', runbook: 'webhooks.md' },
  'ci-cause-stale': { audience: 'operations', threshold: '> 30 min', runbook: 'ci-observer.md' },
  'oauth-reconnect-needed': {
    audience: 'connector-owner',
    threshold: 'immediate',
    runbook: 'connectors.md',
  },
  'clone-revoke-pending': {
    audience: 'operations',
    threshold: '> 1 h',
    runbook: 'credentials.md#clone',
  },
  'security-tripwire': { audience: 'admin', threshold: 'immediate', runbook: 'tripwire.md' },
  'image-config': { audience: 'operations', threshold: 'immediate', runbook: 'images.md' },
  'sat-source-unreadable': {
    audience: 'operations',
    threshold: '3 consecutive',
    runbook: 'satellites.md',
  },
  'objective-breached': { audience: 'operations', threshold: '§4.5', runbook: 'objectives.md' },
  'direct-sender-unconfigured': {
    audience: 'operations',
    threshold: 'immediate',
    runbook: 'notifications.md#direct-sender',
  },
  'credential-in-bundle': {
    audience: 'admin',
    threshold: 'immediate',
    runbook: 'security.md#credential-in-bundle',
  },
  'cross-attempt': {
    audience: 'admin',
    threshold: 'immediate',
    runbook: 'security.md#cross-attempt',
  },
  'pii-sample': { audience: 'admin', threshold: 'weekly', runbook: 'security.md#pii-sample' },
  'dispatch-backlog': { audience: 'operations', threshold: '5 min', runbook: 'visits.md#dispatch' },
  'takeover-loop': { audience: 'operations', threshold: '3 / h', runbook: 'visits.md#takeover' },
  'undeclared-failure': {
    audience: 'operations+plugin-owner',
    threshold: 'immediate',
    runbook: 'plugins.md#undeclared',
  },
  'catalogue-refused': {
    audience: 'admin',
    threshold: 'immediate',
    runbook: 'plugins.md#catalogue',
  },
  'ceiling-below-size': {
    audience: 'operations',
    threshold: 'immediate',
    runbook: 'capacity.md#ceiling',
  },
  'cleanup-failing': {
    audience: 'operations',
    threshold: '3 rounds',
    runbook: 'capacity.md#cleanup',
  },
  'shed-level-4': { audience: 'operations', threshold: 'immediate', runbook: 'capacity.md#shed' },
  'purpose-not-admitted': {
    audience: 'admin',
    threshold: 'immediate',
    runbook: 'gateway.md#purpose',
  },
  'agent-registry-invalid': {
    audience: 'agent-owner+admin',
    threshold: 'on load',
    runbook: 'agents.md#registry',
  },
  'panel-starved': {
    audience: 'operations',
    threshold: 'JDG_PANEL_STARVED_ALERT_S',
    runbook: 'panels.md#starved',
  },
  'reviewer-refusals': {
    audience: 'operations',
    threshold: '3 / 10 min',
    runbook: 'panels.md#refusals',
  },
  'hold-evidence-unwritable': {
    audience: 'operations',
    threshold: '3 rounds',
    runbook: 'engine.md#hold-evidence',
  },
  'read-budget': {
    audience: 'operations',
    threshold: 'once per Run per day',
    runbook: 'sweep.md#read-budget',
  },
  'effect-failed-after-end': {
    audience: 'operations',
    threshold: 'immediate',
    runbook: 'outbox.md#after-end',
  },
} as const satisfies Record<string, AlertCauseRow>

export type AlertCause = keyof typeof ALERT_CAUSES

// `outage` and `objective-breached` anchor on the subject / objective (HLT §4.2).
export function runbookUrl(cause: AlertCause, subject: string): string {
  const base = `docs/runbooks/${ALERT_CAUSES[cause].runbook}`
  return cause === 'outage' || cause === 'objective-breached' ? `${base}#${subject}` : base
}
