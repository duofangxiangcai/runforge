import { registerSchema } from '../../engine/shell/schema-registry'
import './sto.schema'
import '../hlt/hlt.schema'
import '../cio/cio.schema'
import '../sat/sat.schema'
import '../ext/drain/drain.schema'
import '../../runtime/cap/cap.schema'
import '../../engine/eng/eng.schema'
import '../../engine/wfr/wfr.schema'
import '../../engine/swp/swp.schema'
import '../../engine/la/la.schema'
import '../../visit/vex/vex.schema'
import '../../visit/jdg/jdg.schema'

// D-13.6 / STO §6.1 obligation, declared once for every table owner (P6-OPS-JOBS). Each owner's own
// `*.retention` unit keeps the rows it already declared; this unit adds the rows that were missing and the
// erasure links (ticket_column / run link) those owners left out. It only inserts config rows: no DDL on
// another component's table. It runs after every owner unit that declares retention config (dependsOn below): the
// owners' policies are FK targets of these rows (e.g. cap-waiting, health) and owner values win on conflict, so a
// fresh database ends up identical to one where the owners ran first. A missing table is skipped by the reclaimer.
// Values follow the component files (ENG §8, HAC §6, MGW L3.1, AGT, EXT §5, VEX §7, CAP, SWP §7, WFR §8.4);
// where a file is silent the industry default is used and marked "decision" below.
//
// Columns: class, owner, table, time column, run column, ticket column, erase action, run_expr, guard.
// run_expr reaches the owning Run through a *direct* table only (one that has run_column), so the reclaimer can
// always evaluate it while the parent row still exists (retention.ts `order`).

type Row = [
  cls: string,
  owner: string,
  table: string,
  time: string | null,
  run: string | null,
  ticket: string | null,
  action: string,
  runExpr?: string,
  guard?: string,
]

// [data_class, days, anchor, ref_guard, note]
const POLICIES: Array<[string, number, string, boolean, string]> = [
  ['eng-throttle', 30, 'row-time', false, 'decision: ENG throttle_usage per-day counters'],
  ['swp-read', 30, 'row-time', false, 'SWP §7.4 sweep_read_usage'],
  [
    'ticket-state',
    730,
    'row-time',
    false,
    'EXT ticket_projection / ticket_mark: 2 years, erased with the ticket',
  ],
  ['clone-grants', 90, 'row-time', false, 'EXT clone_credential_grant: 90 d after expiry'],
  ['ext-aux', 30, 'row-time', false, 'decision: EXT wiki_authorization (one-shot authorisations)'],
  ['hac-drafts', 1, 'row-time', false, 'HAC §6.3 assist_draft never used: 24 h'],
  ['hac-idem', 1, 'row-time', false, 'HAC §6.4 action_idempotency: 24 h'],
  [
    'hac-norun',
    400,
    'row-time',
    false,
    'decision: HAC records without a Run (400 d like usage records)',
  ],
  ['agt-audit', 400, 'row-time', false, 'AGT admission_audit without a Run: 400 d'],
  [
    'agt-inprocess',
    90,
    'row-time',
    false,
    'AGT inprocess_run without a Run: 90 d (conversation class)',
  ],
  ['rnr-token', 7, 'row-time', false, 'RNR rnr_attempt_token: 7 d after exp'],
  ['mgw-audit', 730, 'row-time', false, 'MGW pseudonym_reversal: 2 years (audit class)'],
  ['mgw-sample', 400, 'row-time', false, 'MGW outbound_sample: 400 d'],
  ['cap-cache', 30, 'done', false, 'decision: CAP dependency_cache rows 30 d after cleaned'],
  ['cap-image', 30, 'row-time', false, 'CAP image_probe: 30 d unused'],
  [
    'wfr-versions',
    730,
    'done',
    false,
    'WFR §8.4 superseded versions with no bound Run (FK keeps bound ones)',
  ],
  ['wfr-sources', 730, 'row-time', false, 'WFR §8.4 sources no version / quarantine row points at'],
]

const OUTBOX_OF = (table: string, col: string): string =>
  `(select o.run_id::text from outbox o where o.id = ${table}.${col})`

const ROWS: Row[] = [
  // ENG: Run records live and die with the Run (2 years after end). `run` is judged last.
  ['run-records', 'eng', 'run', 'ended_at', 'id', 'ticket_ref', 'delete'],
  ['run-records', 'eng', 'plan', null, 'lead_run_id', null, 'delete'],
  [
    'run-records',
    'eng',
    'plan_member',
    null,
    null,
    null,
    'delete',
    `(select p.lead_run_id::text from plan p where p.id = plan_member.plan_id)`,
  ],
  ['run-records', 'eng', 'repeat_instance', null, 'run_id', null, 'delete'],
  ['eng-throttle', 'eng', 'throttle_usage', 'day', null, null, 'delete'],
  ['outbox', 'eng', 'outbox', 'created_at', 'run_id', null, 'delete'],
  [
    'outbox',
    'eng',
    'outbox_cancelled',
    'at',
    null,
    null,
    'delete',
    OUTBOX_OF('outbox_cancelled', 'outbox_id'),
  ],
  [
    'outbox',
    'eng',
    'outbox_resumed',
    'at',
    null,
    null,
    'delete',
    OUTBOX_OF('outbox_resumed', 'outbox_id'),
  ],
  [
    'outbox',
    'eng',
    'outbox_eng_execution',
    'at',
    null,
    null,
    'delete',
    OUTBOX_OF('outbox_eng_execution', 'outbox_id'),
  ],
  // EXT.drain: execution rows go with their outbox row (erasure link only; their time is already declared).
  [
    'outbox',
    'ext',
    'effect_execution',
    'finished_at',
    null,
    null,
    'delete',
    OUTBOX_OF('effect_execution', 'id'),
  ],
  [
    'outbox',
    'ext',
    'effect_outcome',
    'created_at',
    null,
    null,
    'delete',
    OUTBOX_OF('effect_outcome', 'execution_id'),
  ],
  [
    'outbox',
    'ext',
    'effect_notification_delivery',
    'created_at',
    null,
    null,
    'delete',
    OUTBOX_OF('effect_notification_delivery', 'execution_id'),
  ],
  [
    'outbox',
    'vex',
    'dispatch_receipt',
    'received_at',
    null,
    null,
    'delete',
    OUTBOX_OF('dispatch_receipt', 'outbox_id'),
  ],
  ['outbox', 'cap', 'revoke_log', 'at', 'run_id', null, 'delete'],
  // EXT.ports
  ['clone-grants', 'ext', 'clone_credential_grant', 'expires_at', 'run_id', null, 'delete'],
  ['ticket-state', 'ext', 'ticket_projection', 'projected_at', null, 'ticket_ref', 'delete'],
  ['ticket-state', 'ext', 'ticket_mark', 'last_probe_at', null, 'ticket_ref', 'delete'],
  ['ext-aux', 'ext', 'wiki_authorization', 'consumed_at', null, null, 'delete'],
  // SWP
  ['swp-read', 'swp', 'sweep_read_usage', 'day', 'run_id', null, 'delete'],
  ['run-records', 'swp', 'fact_observed', 'observed_at', 'run_id', null, 'delete'],
  // CAP: waiting rows also reach their Run for erasure (retention itself is declared by CAP).
  ['cap-waiting', 'cap', 'waiting_set', 'left_at', 'run_id', null, 'delete'],
  ['cap-cache', 'cap', 'dependency_cache', 'cleaned_at', 'run_id', null, 'delete'],
  ['cap-image', 'cap', 'image_probe', 'last_used_at', null, null, 'delete'],
  // HAC: decision / refusal records (2 years after the Run); append-only trigger blocks UPDATE, so erasure deletes.
  ['run-records', 'hac', 'action_record', 'at', 'run_id', null, 'delete'],
  [
    'run-records',
    'hac',
    'refusal_record',
    'at',
    null,
    null,
    'delete',
    `((refusal_record.target->>'run'))`,
  ],
  ['run-records', 'hac', 'assist_draft', 'created_at', 'run_id', null, 'delete'],
  [
    'hac-drafts',
    'hac',
    'assist_draft',
    'created_at',
    null,
    null,
    'delete',
    undefined,
    'used_by_record is null',
  ],
  ['hac-idem', 'hac', 'action_idempotency', 'at', null, null, 'delete'],
  ['hac-norun', 'hac', 'action_record', 'at', null, null, 'delete', undefined, 'run_id is null'],
  [
    'hac-norun',
    'hac',
    'refusal_record',
    'at',
    null,
    null,
    'delete',
    undefined,
    `(target->>'run') is null`,
  ],
  // VEX: tables keyed by entry_key / attempt reach the Run through visit_status / attempt (both direct).
  [
    'verdicts',
    'vex',
    'unit_split',
    null,
    null,
    null,
    'delete',
    `(select s.run_id::text from visit_status s where s.entry_key = unit_split.entry_key)`,
  ],
  [
    'verdicts',
    'vex',
    'background_task',
    null,
    null,
    null,
    'delete',
    `(select s.run_id::text from visit_status s where s.entry_key = background_task.entry_key)`,
  ],
  [
    'run-records',
    'vex',
    'attempt_transition',
    null,
    null,
    null,
    'delete',
    `(select a.run_id::text from attempt a where a.id = attempt_transition.attempt_id)`,
  ],
  [
    'run-records',
    'vex',
    'manual_claim',
    null,
    null,
    null,
    'delete',
    `(select a.run_id::text from attempt a where a.id = manual_claim.attempt_id)`,
  ],
  // MGW: UsageLog keeps its cost record (no prompt text); erasure pseudonymises the ticket id only.
  ['usage-log', 'mgw', 'usage_log', 'at', null, 'ticket_id', 'pseudonymise:ticket_id'],
  ['run-records', 'mgw', 'attempt_grant', 'issued_at', 'run_id', null, 'delete'],
  ['pseudonym-map', 'mgw', 'pseudonym_map', 'expires_at', null, 'ticket_id', 'delete'],
  ['mgw-audit', 'mgw', 'pseudonym_reversal', 'at', null, 'ticket_id', 'pseudonymise:ticket_id'],
  ['mgw-sample', 'mgw', 'outbound_sample', 'week', null, null, 'delete'],
  // AGT
  ['run-records', 'agt', 'admission_audit', 'at', 'run_id', null, 'delete'],
  ['agt-audit', 'agt', 'admission_audit', 'at', null, null, 'delete', undefined, 'run_id is null'],
  ['transcripts', 'agt', 'inprocess_run', 'queued_at', 'run_id', 'ticket_id', 'delete'],
  [
    'agt-inprocess',
    'agt',
    'inprocess_run',
    'queued_at',
    null,
    null,
    'delete',
    undefined,
    'run_id is null',
  ],
  // RNR
  ['rnr-token', 'rnr', 'rnr_attempt_token', 'exp', null, 'ticket_ref', 'delete'],
  // HLT: notifications follow their alert (FK, cascade); declared for completeness.
  ['health', 'hlt', 'alert_notification', 'created_at', null, null, 'delete'],
  // SAT: suggestions already declared with their ticket column; nothing else holds ticket content.
  // WFR §8.4: a superseded version nobody binds, then the sources nothing points at.
  ['wfr-versions', 'wfr', 'workflow_version', 'superseded_at', null, null, 'delete'],
  [
    'wfr-sources',
    'wfr',
    'workflow_source',
    'submitted_at',
    null,
    null,
    'delete',
    undefined,
    `not exists (select 1 from workflow_version v where v.source_id = workflow_source.id)
     and not exists (select 1 from version_quarantine q where q.source_id = workflow_source.id)
     and submitted_at < (select coalesce(max(w.submitted_at), 'infinity') from workflow_source w where w.name = workflow_source.name)`,
  ],
]

const lit = (v: string | number | boolean | null | undefined): string =>
  v === null || v === undefined
    ? 'null'
    : typeof v === 'string'
      ? `'${v.replace(/'/g, "''")}'`
      : String(v)

export const STO_RETENTION_ALL_SCHEMA = registerSchema({
  name: 'sto.retention-all',
  dependsOn: [
    'sto',
    'hlt.retention',
    'cio',
    'sat',
    'ext.drain.retention',
    'cap.retention',
    'eng.retention',
    'wfr.retention',
    'swp.retention',
    'la.retention',
    'vex',
    'jdg',
  ],
  statements: [
    `insert into retention_policy (data_class, days, anchor, ref_guard, note) values
       ${POLICIES.map((p) => `(${p.map(lit).join(', ')})`).join(',\n       ')}
     on conflict (data_class) do nothing`,
    // New rows are inserted; rows an owner declared earlier gain the links they lacked (existing values win).
    `insert into retention_target (data_class, owner, schema_table, time_column, run_column, ticket_column, erase_action, run_expr, guard_sql) values
       ${ROWS.map((r) => `(${[r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8]].map(lit).join(', ')})`).join(',\n       ')}
     on conflict (data_class, schema_table) do update set
       run_column    = coalesce(retention_target.run_column, excluded.run_column),
       ticket_column = coalesce(retention_target.ticket_column, excluded.ticket_column),
       run_expr      = coalesce(retention_target.run_expr, excluded.run_expr),
       guard_sql     = coalesce(retention_target.guard_sql, excluded.guard_sql)`,
  ],
})
