import '../../edges/sto/sto.schema'
import { registerSchema } from '../../engine/shell/schema-registry'

// JDG §7. Retention (D-13.6) goes through STO's reclaim loop: rows keyed by run_id are deleted
// against ENG's run_ended view (anchor run-end), so the design's run_ended_at columns are not kept.
// verdict / panel_state / finding_override / verdict_blob_evidence: class 'verdicts' (30 days);
// gate_audit: class 'run-records' (2 years, ids and codes only). panel_lane_result goes with its
// panel_state (cascade).
export const JDG_SCHEMA = registerSchema({
  name: 'jdg',
  dependsOn: ['sto'],
  statements: [
    `create table if not exists verdict (
       verdict_key        text        primary key,
       run_id             uuid        not null,
       plan_id            uuid,
       gate_id            text        not null,
       plugin_id          text,
       plugin_fingerprint text,
       command_profile    text,
       image              text        not null,
       tree_hash          text        not null,
       tree_scope         text        not null check (tree_scope in ('whole','code-no-ci')),
       side               text        not null default 'change' check (side in ('change','baseline')),
       peer_heads         jsonb       not null default '[]',
       outcome            text        not null check (outcome in ('passed','red','notRun')),
       not_run_reason     text,
       findings           jsonb       not null default '[]',
       facts              jsonb       not null default '[]',
       flipped            jsonb       not null default '[]',
       produced_by        uuid        not null,
       schema_version     int         not null default 1,
       created_at         timestamptz not null default now(),
       check ((outcome = 'notRun') = (not_run_reason is not null))
     )`,
    `create index if not exists verdict_run on verdict (run_id)`,
    // Verdicts without a reusable key (tree scope none, human gates) — kept for the Run page and
    // for a released HumanGate on resume; looked up by (chain, gate).
    `create table if not exists verdict_unkeyed (
       id                 bigserial   primary key,
       run_id             uuid,
       chain_id           text        not null,
       gate_id            text        not null,
       attempt_id         text        not null,
       plugin_fingerprint text,
       outcome            text        not null check (outcome in ('passed','red','notRun')),
       not_run_reason     text,
       findings           jsonb       not null default '[]',
       facts              jsonb       not null default '[]',
       human_action       uuid,
       created_at         timestamptz not null default now()
     )`,
    `create index if not exists verdict_unkeyed_chain on verdict_unkeyed (chain_id, gate_id)`,
    `create index if not exists verdict_unkeyed_run on verdict_unkeyed (run_id)`,
    `create table if not exists verdict_blob_evidence (
       run_scope          text  not null,
       gate_id            text  not null,
       plugin_fingerprint text  not null,
       blob_sha           text  not null,
       evidence           jsonb not null,
       run_id             uuid  not null,
       primary key (run_scope, gate_id, plugin_fingerprint, blob_sha)
     )`,
    `create index if not exists verdict_blob_evidence_run on verdict_blob_evidence (run_id)`,
    `create table if not exists panel_state (
       chain_id       text        primary key,
       run_id         uuid,
       entry_key      text        not null,
       gate_id        text        not null,
       lanes_run      text[]      not null default '{}',
       open_findings  jsonb       not null default '[]',
       rejections     jsonb       not null default '[]',
       round_no       int         not null default 0,
       round_state    text        not null default 'idle' check (round_state in ('idle','reviewing','folding')),
       deferred_since timestamptz,
       version        int         not null default 0,
       schema_version int         not null default 1
     )`,
    `create index if not exists panel_state_run on panel_state (run_id)`,
    // K-175: lanes_run only grows.
    `create or replace function panel_state_lanes_grow() returns trigger language plpgsql as $$
     begin
       if not (old.lanes_run <@ new.lanes_run) then
         raise exception 'panel_state.lanes_run is grow-only (K-175)';
       end if;
       return new;
     end $$`,
    `do $$ begin
       if not exists (select 1 from pg_trigger where tgname = 'panel_state_lanes_grow' and tgrelid = 'panel_state'::regclass) then
         create trigger panel_state_lanes_grow before update on panel_state
           for each row execute function panel_state_lanes_grow();
       end if;
     end $$`,
    `create table if not exists panel_lane_result (
       chain_id      text        not null references panel_state on delete cascade,
       round_no      int         not null,
       lane          text        not null,
       try           smallint    not null check (try in (1, 2)),
       status        text        not null check (status in ('open','verdict','noVerdict','refused','notRun','aborted')),
       cause         text,
       verdict       jsonb,
       usage_ref     text,
       started_at    timestamptz,
       finished_at   timestamptz,
       late          boolean     not null default false,
       primary key (chain_id, round_no, lane, try)
     )`,
    `create index if not exists panel_lane_open on panel_lane_result (chain_id, round_no) where status = 'open'`,
    `create index if not exists panel_lane_late on panel_lane_result (chain_id) where late`,
    `create table if not exists gate_audit (
       id          bigserial   primary key,
       attempt_id  text        not null,
       run_id      uuid,
       gate_id     text        not null,
       event       text        not null,
       detail      jsonb       not null default '{}',
       at          timestamptz not null default now()
     )`,
    `create index if not exists gate_audit_attempt on gate_audit (attempt_id)`,
    `create index if not exists gate_audit_run on gate_audit (run_id)`,
    `create table if not exists finding_override (
       run_id            uuid  not null,
       entry_key         text  not null,
       finding_ref       text  not null check (finding_ref like 'fr1:%'),
       action_record_id  uuid  not null,
       at                timestamptz not null default now(),
       primary key (run_id, entry_key, finding_ref)
     )`,
    `insert into retention_target (data_class, owner, schema_table, time_column, run_column, ticket_column, erase_action, batch) values
       ('verdicts', 'jdg', 'verdict', null, 'run_id', null, 'delete', 500),
       ('verdicts', 'jdg', 'verdict_unkeyed', null, 'run_id', null, 'delete', 500),
       ('verdicts', 'jdg', 'verdict_blob_evidence', null, 'run_id', null, 'delete', 500),
       ('verdicts', 'jdg', 'panel_state', null, 'run_id', null, 'delete', 500),
       ('verdicts', 'jdg', 'finding_override', null, 'run_id', null, 'delete', 500),
       ('run-records', 'jdg', 'gate_audit', null, 'run_id', null, 'delete', 500)
     on conflict (data_class, schema_table) do nothing`,
  ],
})

// NEW-R3-4 (VEX request): an override names the exact Finding — ref plus, when given, severity and
// content hash — so the key is relaxed from (run, entry, ref) to include both.
export const JDG_OVERRIDE_KEY_SCHEMA = registerSchema({
  name: 'jdg.override-key',
  dependsOn: ['jdg'],
  statements: [
    `alter table finding_override add column if not exists severity text`,
    `alter table finding_override add column if not exists content_hash text check (content_hash is null or content_hash like 'fh1:%')`,
    `alter table finding_override drop constraint if exists finding_override_pkey`,
    `create unique index if not exists finding_override_key on finding_override
       (run_id, entry_key, finding_ref, coalesce(severity, ''), coalesce(content_hash, ''))`,
  ],
})
