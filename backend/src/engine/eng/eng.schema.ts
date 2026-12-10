import { registerSchema } from '../shell'
import '../shell/engine-common.schema'
import '../../edges/sto/sto.schema'

// ENG's tables are unit 'eng' (engine/shell/engine-common.schema.ts). This unit adds the history
// kind 'counted' (a below-Limit `charge` move, which needs its eventKey row for idempotency) and the
// read-only views ENG publishes (ENG §2; integration 2026-11-19 names).
export const ENG_VIEWS_SCHEMA = registerSchema({
  name: 'eng.views',
  dependsOn: ['eng'],
  statements: [
    `alter table run_history drop constraint if exists run_history_kind_check`,
    `alter table run_history add constraint run_history_kind_check check (kind in ('enter','hold','release','noTransition',
       'fact','dispatched','deferredFirst','repin','behaviourChange','repeatExpanded','interruptRequested','comment','cancel',
       'effectRetry','undelivered','planRelay','phase','effectOutcome','accept','counted'))`,
    // Plan action dropGroup (K-285): a dropped group keeps its member row without a Run.
    `alter table plan_member drop constraint if exists plan_member_no_run_reason_check`,
    `alter table plan_member add constraint plan_member_no_run_reason_check check (no_run_reason in ('leadNotDelegated',
       'predecessorNotDone','repoOutOfScope','repoWithoutBinding','dropped'))`,
    `create or replace view run_current_entry as
       select r.id as run_id, r.entry_key, r.station, r.state, r.state = 'cancelled' as cancelled, r.plan_id,
              h.reason as hold_reason,
              e.payload->>'entryCause' as entry_cause, e.payload->'reopen' as reopen,
              r.entry_findings, r.interrupt_request is not null as interrupt_requested,
              coalesce(m.writable_scope, jsonb_build_array(r.repo)) as repo_scope,
              r.visit_stage, r.pending_effects, r.workflow_name, r.workflow_version, r.ticket_ref, r.repo,
              r.dispatch_gen, r.version,
              -- appended (create or replace may only add columns): Source context for VEX/SWP (S5 level, merge commit)
              (select jsonb_build_object('id', i.repeat_id, 'index', i.index, 'params', i.params) from repeat_instance i
                where i.run_id = r.id and i.state in ('pending','running')
                order by i.expansion_entry_key desc, i.index limit 1) as repeat_current,
              (select x.payload->'evidence'->>'mergeSha' from run_history x
                where x.run_id = r.id and x.payload->'evidence' ? 'mergeSha' order by x.seq desc limit 1) as merge_sha
         from run r
         left join hold h on h.run_id = r.id and h.released_at is null
         left join lateral (select payload from run_history x where x.run_id = r.id and x.entry_key = r.entry_key
                              and x.kind = 'enter' order by x.seq desc limit 1) e on true
         left join plan_member m on m.run_id = r.id`,
    `create or replace view run_history_view as
       select run_id, to_station as station, entry_key, at from run_history where kind = 'enter'`,
    // external read interface per ENG.md §2 (HAC, SWP)
    `create or replace view hold_open_v as
       select id as hold_id, run_id, entry_key, reason, evidence, awaits, release_target, seq, since
         from hold where released_at is null`,
    // Run list / page: ENG is the owner; HAC's hac_run_list_v / hac_run_page_v read these (HI-11: never
    // workflow_version, so a missing or quarantined version still renders).
    `drop view if exists run_page_v cascade`,
    `drop view if exists run_list_v cascade`,
    `create view run_list_v as
       select r.id as run_id, r.ticket_ref, r.ticket_synthetic, r.repo,
              r.workflow_name || '@' || r.workflow_version as workflow_ref, r.workflow_name, r.workflow_version,
              r.station, r.entry_key, r.state, r.visit_stage, r.terminal_kind, r.plan_id,
              h.id as hold_id, h.reason as hold_reason, h.since as hold_since,
              case when h.id is null then null else now() - h.since end as held_for,
              d.cause as deferral_cause, d.first_seen as deferred_since,
              r.created_at, r.ended_at
         from run r
         left join hold h on h.run_id = r.id and h.released_at is null
         left join dispatch_deferral d on d.run_id = r.id and d.entry_key = r.entry_key`,
    `create view run_page_v as
       select l.*, r.version as run_version, r.created_by, r.pending_effects, r.entry_findings,
              r.interrupt_request, r.last_event_key,
              h.evidence as hold_evidence, h.release_target, h.awaits as hold_awaits, h.entry_key as hold_entry_key
         from run_list_v l
         join run r on r.id = l.run_id
         left join hold h on h.id = l.hold_id`,
    // external read interface per ENG.md §2 (HAC, SWP, STO)
    `create or replace view plan_v as
       select p.id as plan_id, p.lead_run_id, p.status, p.repos, p.relay, p.version,
              coalesce(jsonb_agg(jsonb_build_object('groupId', m.group_id, 'index', m.index, 'runId', m.run_id, 'repo', m.repo,
                       'role', m.role, 'noRunReason', m.no_run_reason)) filter (where m.plan_id is not null), '[]') as members
         from plan p left join plan_member m on m.plan_id = p.id group by p.id`,
    // external read interface per ENG.md §2 (SWP)
    `create or replace view run_by_external_ref_v as
       select id as run_id, ticket_ref, repo, state, workflow_name from run`,
    `create or replace view outcome_consumed as
       select substring(event_key from 9)::bigint as outcome_id from run_history
        where event_key ~ '^outcome:[0-9]+$'`,
    `create or replace view run_ended as
       select id as run_id, ended_at, ticket_ref from run where state in ('done','cancelled')`,
    // external read interface per ENG.md §2 (HLT metrics)
    `create or replace view run_transition as
       select run_id, to_station as station, at from run_history where kind = 'enter'`,
    // external read interface per ENG.md §2 (HLT metrics)
    `create or replace view hold_released as
       select run_id, reason, released_at from hold where released_at is not null`,
    // external read interface per ENG.md §2 (HLT metrics)
    `create or replace view dispatch_deferral_v as
       select cause, last_seen as at, run_id, entry_key, rounds from dispatch_deferral`,
    // external read interface per ENG.md §2
    `create or replace view dispatch_hold_v as
       select workflow_name, is_on, reason, set_by, set_at from dispatch_hold`,
  ],
})

// Retention (STO §6.1 obligation): ENG's per-Run records live and die with their Run (2 years after end).
export const ENG_RETENTION_SCHEMA = registerSchema({
  name: 'eng.retention',
  dependsOn: ['eng.views', 'sto'],
  statements: [
    `insert into retention_target (data_class, owner, schema_table, time_column, run_column, ticket_column, erase_action, batch)
     values ('run-records', 'eng', 'dispatch_deferral', 'last_seen', 'run_id', null, 'delete', 500),
            ('run-records', 'eng', 'run_history', 'at', 'run_id', null, 'delete', 500),
            ('run-records', 'eng', 'hold', 'since', 'run_id', null, 'delete', 500)
     on conflict (data_class, schema_table) do nothing`,
  ],
})
