import { registerSchema } from '../../engine/shell'

// HLT §5. Tables live in the app schema (pinned search_path) rather than a separate `hlt` schema, so
// every reader uses the same unqualified names as everywhere else in the backend.
export const HLT_SCHEMA = registerSchema({
  name: 'hlt',
  statements: [
    `create table if not exists health_alert (
       id           uuid primary key default gen_random_uuid(),
       subject      text not null,
       cause        text not null,
       since        timestamptz not null default now(),
       last_seen    timestamptz not null default now(),
       recovered_at timestamptz,
       notify       text not null,
       runbook_url  text not null,
       evidence     jsonb not null default '{}'::jsonb,
       buffered     boolean not null default false
     )`,
    `create unique index if not exists health_alert_open on health_alert (subject, cause)
       where recovered_at is null`,
    `create index if not exists health_alert_recovered on health_alert (recovered_at)`,
    `create table if not exists alert_notification (
       id           uuid primary key default gen_random_uuid(),
       alert_id     uuid not null references health_alert(id) on delete cascade,
       kind         text not null check (kind in ('open','close')),
       state        text not null default 'pending' check (state in ('pending','delivered','failed','direct')),
       created_at   timestamptz not null default now(),
       delivered_at timestamptz
     )`,
    `create index if not exists alert_notification_state on alert_notification (state)`,
    `create table if not exists outage_window (
       id        uuid primary key default gen_random_uuid(),
       subject   text not null,
       opened_at timestamptz not null,
       closed_at timestamptz,
       source    text not null check (source in ('breaker','db-probe'))
     )`,
    `create unique index if not exists outage_window_open on outage_window (subject) where closed_at is null`,
    `create index if not exists outage_window_range on outage_window
       using gist (tstzrange(opened_at, coalesce(closed_at, 'infinity'::timestamptz)))`,
    `create table if not exists loop_tick (
       loop         text primary key,
       last_tick_at timestamptz not null,
       interval_s   int not null,
       liveness     boolean not null
     )`,
    `create table if not exists alert_cause (
       cause       text primary key,
       audience    text not null,
       threshold   text not null,
       runbook_url text not null
     )`,
    `create table if not exists objective_eval (
       objective text not null,
       at        timestamptz not null,
       value     numeric,
       met       boolean not null,
       primary key (objective, at)
     )`,
    // Published views: EXT.drain delivers notifications; HAC / operator list; VEX / SWP classification.
    `create or replace view hlt_notification_pending as
       select n.id, n.alert_id, n.kind, a.notify as audience_role, a.subject, a.cause, a.runbook_url, a.evidence
         from alert_notification n join health_alert a on a.id = n.alert_id
        where n.state = 'pending'`,
    `create or replace view hlt_open_alerts as
       select id, subject, cause, since, last_seen, notify, runbook_url, evidence
         from health_alert where recovered_at is null`,
    // external read interface per HLT.md §5 (VEX classifier, SWP)
    `create or replace view hlt_outage_open as
       select id, subject, opened_at, source from outage_window where closed_at is null`,
  ],
})

export const HLT_RETENTION_SCHEMA = registerSchema({
  name: 'hlt.retention',
  dependsOn: ['hlt', 'sto'],
  statements: [
    `insert into retention_policy (data_class, days, anchor, ref_guard, note)
     values ('health', 400, 'done', false, 'HLT: alerts 400 d after recovery, outage windows 400 d'),
            ('objectives', 90, 'row-time', false, 'HLT objective_eval')
     on conflict (data_class) do nothing`,
    `insert into retention_target (data_class, owner, schema_table, time_column, run_column, ticket_column, erase_action, batch)
     values ('health', 'hlt', 'health_alert', 'recovered_at', null, null, 'delete', 500),
            ('health', 'hlt', 'outage_window', 'closed_at', null, null, 'delete', 500),
            ('objectives', 'hlt', 'objective_eval', 'at', null, null, 'delete', 500)
     on conflict (data_class, schema_table) do nothing`,
  ],
})
