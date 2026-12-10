import { registerSchema } from '../../engine/shell'
import '../sto/sto.schema'
import '../../runtime/mgw/mgw.schema'

// SAT §5. Pinned app schema like every other component. Inv 1: no SAT table references a Run table
// (no foreign key into run/hold/visit/attempt); principals are text (the server-side principal).
// Additions beyond §5: `sat_cursor` (the last webhook_inbox_v id each poller consumed) and the
// `recording` switch row; advisor_suggestion has the extra states queued/investigating/unavailable
// for the persisted investigation queue.
export const SAT_SCHEMA = registerSchema({
  name: 'sat',
  dependsOn: ['sto', 'mgw'],
  statements: [
    `create table if not exists sat_switch (
       service    text primary key,
       manual_on  boolean not null default true,
       shed       boolean not null default false,
       shed_cause text,
       shed_clear_since timestamptz,
       changed_by text,
       changed_at timestamptz not null default now(),
       reason     text
     )`,
    `insert into sat_switch (service) values ('advisor'),('mr-review'),('wiki-observer'),('prod-feedback'),('doc-session'),('textgen'),('recording')
     on conflict (service) do nothing`,
    `create table if not exists sat_cursor (
       consumer text primary key,
       last_id  bigint not null
     )`,
    `create table if not exists advisor_suggestion (
       id            uuid primary key default gen_random_uuid(),
       ticket_ref    text not null,
       requested_by  text not null,
       agent_version text not null default '',
       text          text not null default '',
       provenance    jsonb not null default '{}'::jsonb,
       state         text not null check (state in ('queued','investigating','proposed','accepted','rejected','expired','unavailable')),
       why           text,
       decided_by    text,
       decided_at    timestamptz,
       version       int not null default 1,
       created_at    timestamptz not null default now()
     )`,
    `create index if not exists advisor_suggestion_ticket on advisor_suggestion (ticket_ref, state)`,
    `create table if not exists advisor_daily (
       day   date primary key,
       count int not null
     )`,
    // F-141: only accepted suggestions reach a station (EXT Ticket.readAmendments reads this view).
    `create or replace view advisor_amendment as
       select ticket_ref, id as suggestion_id, text, provenance, decided_by as accepted_by, decided_at as accepted_at
         from advisor_suggestion where state = 'accepted'`,
    `create table if not exists mr_review (
       project         text not null,
       mr_iid          int not null,
       head_sha        text not null,
       state           text not null check (state in ('reviewing','posted','escalated','skipped','failed')),
       reason          text,
       comment_note_id bigint,
       usage_log_id    uuid,
       created_at      timestamptz not null default now(),
       primary key (project, mr_iid, head_sha)
     )`,
    `create table if not exists wiki_index_state (
       page       text primary key,
       revision   text not null,
       indexed_at timestamptz,
       fresh      boolean not null default false,
       last_error text
     )`,
    `create table if not exists wiki_unauthorised_write (
       id       uuid primary key default gen_random_uuid(),
       page     text not null,
       revision text not null,
       author   text,
       seen_at  timestamptz not null default now(),
       notified boolean not null default false,
       unique (page, revision)
     )`,
    `create table if not exists doc_session (
       id            uuid primary key default gen_random_uuid(),
       page          text not null,
       intent        text not null,
       by_principal  text not null,
       state         text not null check (state in ('drafting','gating','writing','written','unavailable','gave-up','refused')),
       outcome       text,
       why           text,
       base_revision text,
       draft         text,
       turns         int not null default 0,
       gate_audit_id text,
       ledger_key    text unique,
       created_at    timestamptz not null default now(),
       ended_at      timestamptz
     )`,
    `create index if not exists doc_session_open on doc_session (state) where ended_at is null`,
    // Every SAT model call is its own MGW purpose (inv 8); Admin edits of these rows win.
    `insert into purpose (name, protocol, tools, counts_to_budget) values
       ('advisor', null, false, false), ('mr-review', null, false, false), ('doc-session', null, false, false)
     on conflict (name) do nothing`,
    `insert into retention_policy (data_class, days, anchor, ref_guard, note) values
       ('sat-90', 90, 'row-time', false, 'SAT advisor_suggestion, mr_review, doc_session'),
       ('sat-400', 400, 'row-time', false, 'SAT wiki_unauthorised_write'),
       ('sat-30', 30, 'row-time', false, 'SAT advisor_daily')
     on conflict (data_class) do nothing`,
    `insert into retention_target (data_class, owner, schema_table, time_column, run_column, ticket_column, erase_action, batch) values
       ('sat-90', 'sat', 'advisor_suggestion', 'created_at', null, 'ticket_ref', 'delete', 500),
       ('sat-90', 'sat', 'mr_review', 'created_at', null, null, 'delete', 500),
       ('sat-90', 'sat', 'doc_session', 'created_at', null, null, 'delete', 500),
       ('sat-400', 'sat', 'wiki_unauthorised_write', 'seen_at', null, null, 'delete', 500),
       ('sat-30', 'sat', 'advisor_daily', 'day', null, null, 'delete', 500)
     on conflict (data_class, schema_table) do nothing`,
  ],
})
