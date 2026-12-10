import { registerSchema } from '../shell'
import { RECORD_KINDS, REFUSAL_KINDS } from './hac.types'
import '../eng/eng.schema'

const list = (xs: readonly string[]): string => xs.map((x) => `'${x}'`).join(',')

// HAC §6.1-§6.4: HAC's own tables (append-only records, assist drafts, idempotency).
export const HAC_SCHEMA = registerSchema({
  name: 'hac',
  dependsOn: ['eng'],
  statements: [
    `create table if not exists action_record (
       id                   uuid primary key default gen_random_uuid(),
       at                   timestamptz not null default now(),
       person_user_id       text not null,
       person_account_roles text[] not null,
       action               text not null,
       kind                 text not null check (kind in (${list(RECORD_KINDS)})),
       applied              boolean not null,
       run_id               uuid,
       entry_key            text,
       station              text,
       workflow_ref         text,
       plan_id              uuid,
       pending_item_id      text,
       ledger_ref           jsonb,
       reason               text not null check (length(trim(reason)) > 0),
       hold_id              uuid,
       hold_since           timestamptz,
       hold_released_at     timestamptz,
       bound_to             text,
       bound_facts          jsonb,
       external_evidence    jsonb,
       override             boolean not null default false,
       finding_rulings      jsonb,
       chosen_artifacts     jsonb,
       reading_trace        jsonb,
       answers              jsonb,
       route                jsonb,
       quorum               jsonb,
       assist_draft_ids     uuid[],
       fanout_parent_id     uuid,
       move_result          jsonb,
       idem_key             text unique,
       schema_version       int not null
     )`,
    `create index if not exists action_record_run on action_record (run_id, at)`,
    `create index if not exists action_record_plan on action_record (plan_id, at)`,
    `create index if not exists action_record_quorum on action_record (run_id, entry_key)
       where kind = 'sign' and not applied`,
    `create or replace function action_record_append_only() returns trigger language plpgsql as $$
     begin raise exception 'action_record / refusal_record are append-only'; end $$`,
    `do $$ begin
       create trigger action_record_no_update before update on action_record
         for each row execute function action_record_append_only();
     exception when duplicate_object then null; end $$`,

    `create table if not exists refusal_record (
       id               uuid primary key default gen_random_uuid(),
       at               timestamptz not null default now(),
       person_user_id   text not null,
       action           text not null,
       target           jsonb not null,
       kind             text not null check (kind in (${list(REFUSAL_KINDS)})),
       text             text not null,
       checks           jsonb not null,
       request          jsonb not null,
       idem_key         text,
       fanout_parent_id uuid,
       schema_version   int not null
     )`,
    `create index if not exists refusal_record_run on refusal_record ((target->>'run'), at)`,
    `do $$ begin
       create trigger refusal_record_no_update before update on refusal_record
         for each row execute function action_record_append_only();
     exception when duplicate_object then null; end $$`,

    `create table if not exists assist_draft (
       id              uuid primary key default gen_random_uuid(),
       run_id          uuid not null,
       entry_key       text not null,
       gate            text,
       kind            text not null check (kind in ('translate','draft')),
       input_hash      text not null,
       text            text not null,
       purpose         text not null,
       usage_log_id    text,
       created_by      text not null,
       created_at      timestamptz not null default now(),
       used_by_record  uuid
     )`,
    `create index if not exists assist_draft_created on assist_draft (created_at) where used_by_record is null`,

    // response is null while the first request with this key is still running (claim row).
    `create table if not exists action_idempotency (
       idem_key text primary key,
       response jsonb,
       at       timestamptz not null default now()
     )`,
  ],
})

// HAC §6.5: read-only views. HI-11: hac_run_list_v reads only ENG's run_list_v (run, hold, dispatch_deferral)
// plus HLT's open alert count and never workflow_version, so a missing/quarantined version still renders.
export const HAC_VIEWS_SCHEMA = registerSchema({
  name: 'hac.views',
  dependsOn: ['hac', 'eng', 'eng.views', 'la', 'hlt', 'sto'],
  statements: [
    // ENG owns the Run list / page views (run_list_v, run_page_v); HAC adds only HLT's open-alert count.
    `drop view if exists hac_board_v`,
    `drop view if exists hac_run_page_v`,
    `drop view if exists hac_run_list_v`,
    `create view hac_run_list_v as
       select l.*, (select count(*) from health_alert a
                     where a.recovered_at is null and a.subject = 'run:' || l.run_id::text)::int as open_alerts
         from run_list_v l`,

    `create view hac_run_page_v as
       select p.*, (select count(*) from health_alert a
                     where a.recovered_at is null and a.subject = 'run:' || p.run_id::text)::int as open_alerts
         from run_page_v p`,

    `create or replace view human_sendback_view as
       select a.run_id, a.entry_key, a.reason, a.finding_rulings as findings, a.at,
              a.route, a.person_user_id
         from action_record a
        where a.action = 'sendback' and a.applied`,

    `create or replace view hac_pending_item_v as
       select p.id, p.station, p.run_id, p.ticket_ref, p.from_kind, p.findings, p.actions, p.state,
              p.last_evidence, p.version, p.created_at, p.done_at, p.deadline_id,
              r.state as run_state, r.workflow_name || '@' || r.workflow_version as workflow_ref
         from pending_item p left join run r on r.id = p.run_id`,

    `create or replace view hac_board_v as
       select workflow_name, station, state, hold_reason, count(*)::int as runs,
              min(hold_since) as oldest_hold
         from run_list_v where state in ('active','held')
        group by workflow_name, station, state, hold_reason`,
  ],
})
