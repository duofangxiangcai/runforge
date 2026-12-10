import { registerSchema } from '../../engine/shell'

// STO §6. App schema (pinned search_path), not a separate `sto` schema: every reader uses the same
// unqualified names. Additions to the design's columns, each needed by an interface in STO §2:
// artifact.unit/meta (latestCheckpoint), artifact.station/type (ArtifactRead.accepted, putRevision),
// ledger_entry.decision_record_id/cleared_at (editLedger, retention), pending_item.done_at, retention_target.run_column (run-end anchor).
export const STO_SCHEMA = registerSchema({
  name: 'sto',
  statements: [
    `create table if not exists artifact (
       id          uuid primary key default gen_random_uuid(),
       attempt_id  text,
       run_id      uuid not null,
       ticket_ref  text,
       phase       text not null,
       name        text not null,
       class       text not null check (class in ('deliverable','bundle','checkpoint','transcript','result',
                     'log-tail','recording')),
       path        text not null,
       sha256      text not null,
       size        bigint not null,
       state       text not null check (state in ('stored','reclaimed','erased','lost')),
       unit        text,
       station     text,
       type        text,
       meta        jsonb not null default '{}'::jsonb,
       created_at  timestamptz not null default now(),
       ttl_from    timestamptz,
       reclaimed_at timestamptz
     )`,
    `create index if not exists artifact_state_ttl on artifact (state, ttl_from)`,
    `create index if not exists artifact_ticket on artifact (ticket_ref)`,
    `create index if not exists artifact_run on artifact (run_id)`,
    `create unique index if not exists artifact_live_path on artifact (path) where state = 'stored'`,
    `create table if not exists artifact_ref (
       artifact_id uuid not null references artifact(id) on delete cascade,
       holder_kind text not null check (holder_kind in ('hold-evidence','ledger-entry','recording','deliverable',
                     'verdict','plan','action-record')),
       holder_id   text not null,
       created_at  timestamptz not null default now(),
       primary key (artifact_id, holder_kind, holder_id)
     )`,
    `create index if not exists artifact_ref_holder on artifact_ref (holder_kind, holder_id)`,
    `create table if not exists ledger_entry (
       ledger             text not null,
       owner_station      text not null,
       key                text not null,
       version            int not null,
       state              text not null check (state in ('open','cleared','promoted')),
       payload            jsonb not null,
       schema_version     int not null,
       written_by_station text not null,
       run_id             uuid,
       ticket_ref         text,
       effect_idem_key    text,
       decision_record_id text,
       cleared_at         timestamptz,
       updated_at         timestamptz not null default now(),
       primary key (ledger, key)
     )`,
    `create index if not exists ledger_entry_ticket on ledger_entry (ticket_ref)`,
    `create table if not exists pending_item (
       id             uuid primary key default gen_random_uuid(),
       station        text not null,
       run_id         uuid,
       ticket_ref     text,
       from_kind      text not null,
       findings       jsonb not null,
       actions        jsonb not null,
       deadline_id    uuid,
       workspace_rule text,
       state          text not null check (state in ('open','acting','settled','disposed')),
       last_evidence  jsonb,
       version        int not null,
       created_at     timestamptz not null default now(),
       done_at        timestamptz
     )`,
    `create index if not exists pending_item_station_state on pending_item (station, state)`,
    `create table if not exists retention_policy (
       data_class text primary key,
       days       int not null,
       anchor     text not null check (anchor in ('run-end','row-time','visit-end','done','computed','file-time')),
       ref_guard  boolean not null default false,
       note       text
     )`,
    `create table if not exists retention_target (
       data_class    text not null references retention_policy(data_class),
       owner         text not null,
       schema_table  text not null,
       time_column   text,
       run_column    text,
       ticket_column text,
       erase_action  text not null,
       batch         int not null default 500,
       primary key (data_class, schema_table)
     )`,
    // D-13.6 additions (P6-OPS-JOBS): run_expr = SQL giving the owning Run id (text) for tables with no run column
    // of their own (owner code, never user input); guard_sql = extra predicate a row must meet to be reclaimed.
    `alter table retention_target add column if not exists run_expr text`,
    `alter table retention_target add column if not exists guard_sql text`,
    // One row per reclaim tick (STO schedule record; 90 days).
    `create table if not exists retention_run (
       id          uuid primary key default gen_random_uuid(),
       kind        text not null check (kind in ('reclaim')),
       started_at  timestamptz not null default now(),
       finished_at timestamptz,
       rows        jsonb not null default '{}'::jsonb,
       artifacts   jsonb not null default '{}'::jsonb,
       tombstones  int not null default 0,
       tmp_files   int not null default 0,
       errors      jsonb not null default '[]'::jsonb
     )`,
    `create index if not exists retention_run_started on retention_run (started_at desc)`,
    `create table if not exists erasure_record (
       id             uuid primary key default gen_random_uuid(),
       ticket_hash    text not null unique,
       requested_by   text not null,
       started_at     timestamptz not null default now(),
       finished_at    timestamptz,
       classes        jsonb not null default '{}'::jsonb,
       complete_after timestamptz
     )`,
    `create table if not exists backup_run (
       id              uuid primary key default gen_random_uuid(),
       kind            text not null check (kind in ('dump','drill')),
       started_at      timestamptz not null default now(),
       finished_at     timestamptz,
       state           text not null check (state in ('running','succeeded','failed')),
       bytes           bigint,
       sha256          text,
       path            text,
       restore_seconds int,
       error           text
     )`,
    `create index if not exists backup_run_kind on backup_run (kind, started_at desc)`,
    `create table if not exists disk_sample (
       at                timestamptz primary key default now(),
       ssd_used_pct      numeric not null,
       artifact_used_pct numeric not null,
       level             text not null check (level in ('ok','shed','alert'))
     )`,
    // Published views (STO §2).
    `create or replace view sto_disk_pressure as
       select level, ssd_used_pct, at from disk_sample order by at desc limit 1`,
    `create or replace view backup_run_v as select * from backup_run`,
    `create or replace view v_erasure_request as
       select ticket_hash as ticket_id, started_at as requested_at from erasure_record`,
    `create or replace view v_ticket_retention as
       select ticket_id, max(holds_until) as holds_until from (
         select a.ticket_ref as ticket_id, coalesce(a.ttl_from, a.created_at) + make_interval(days => p.days) as holds_until
           from artifact a join retention_policy p on p.data_class = case
             when a.class in ('transcript','log-tail') then 'transcripts'
             when a.class = 'checkpoint' then 'checkpoints'
             when a.class = 'recording' then 'recordings' else 'artifacts' end
          where a.ticket_ref is not null and a.state = 'stored'
         union all
         select l.ticket_ref, l.updated_at + make_interval(days => p.days)
           from ledger_entry l join retention_policy p on p.data_class = 'ledgers' where l.ticket_ref is not null
         union all
         select i.ticket_ref, coalesce(i.done_at, now()) + make_interval(days => p.days)
           from pending_item i join retention_policy p on p.data_class = 'pending-items' where i.ticket_ref is not null
       ) t group by ticket_id`,
    // STO §6.1 retention table (D-13.6). Removing a class needs a record.
    `insert into retention_policy (data_class, days, anchor, ref_guard, note) values
       ('run-records', 730, 'run-end', false, 'ENG run/run_history/hold; HAC action/refusal records; LA tables'),
       ('usage-log', 400, 'row-time', false, 'MGW usage_log'),
       ('verdicts', 30, 'run-end', false, 'JDG verdict, panel_state'),
       ('outbox', 90, 'done', false, 'ENG outbox; EXT effect_execution, effect_outcome, notification_delivery'),
       ('webhook-inbox', 14, 'row-time', false, 'SWP webhook_inbox'),
       ('transcripts', 90, 'run-end', false, 'STO artifact classes transcript, log-tail'),
       ('checkpoints', 7, 'visit-end', false, 'STO artifact class checkpoint'),
       ('artifacts', 30, 'run-end', true, 'STO artifact, other classes'),
       ('recordings', 90, 'row-time', true, 'STO artifact class recording, unless referenced'),
       ('pseudonym-map', 0, 'computed', false, 'MGW pseudonym_map: max of the classes holding the ticket'),
       ('backups', 14, 'file-time', false, 'backup CronJob dumps'),
       ('ledgers', 730, 'done', false, 'STO ledger_entry: kept until cleared + 2 years; erased with the ticket'),
       ('pending-items', 730, 'done', false, 'STO pending_item: 2 years after done'),
       ('sto-records', 730, 'row-time', false, 'STO erasure_record'),
       ('backup-runs', 90, 'row-time', false, 'STO backup_run'),
       ('disk-samples', 7, 'row-time', false, 'STO disk_sample'),
       ('retention-runs', 90, 'row-time', false, 'STO retention_run')
     on conflict (data_class) do nothing`,
    `insert into retention_target (data_class, owner, schema_table, time_column, run_column, ticket_column, erase_action, batch) values
       ('transcripts', 'sto', 'artifact', 'ttl_from', null, 'ticket_ref', 'artifact', 500),
       ('checkpoints', 'sto', 'artifact', 'ttl_from', null, 'ticket_ref', 'artifact', 500),
       ('artifacts', 'sto', 'artifact', 'ttl_from', null, 'ticket_ref', 'artifact', 500),
       ('recordings', 'sto', 'artifact', 'ttl_from', null, 'ticket_ref', 'artifact', 500),
       ('ledgers', 'sto', 'ledger_entry', 'cleared_at', null, 'ticket_ref', 'delete', 500),
       ('pending-items', 'sto', 'pending_item', 'done_at', null, 'ticket_ref', 'delete', 500),
       ('sto-records', 'sto', 'erasure_record', 'finished_at', null, null, 'delete', 500),
       ('backup-runs', 'sto', 'backup_run', 'started_at', null, null, 'delete', 500),
       ('disk-samples', 'sto', 'disk_sample', 'at', null, null, 'delete', 500),
       ('retention-runs', 'sto', 'retention_run', 'started_at', null, null, 'delete', 500)
     on conflict (data_class, schema_table) do nothing`,
  ],
})
