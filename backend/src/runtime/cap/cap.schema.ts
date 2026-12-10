import { registerSchema } from '../../engine/shell'
import '../../engine/shell/engine-common.schema'
import '../../edges/sto/sto.schema'

// CAP §L3.1. waiting_set itself is unit 'cap.waiting' (engine-common); this unit owns the rest and
// the published views. Extra columns beyond §L3.1 (marked) are implementation needs.
export const CAP_SCHEMA = registerSchema({
  name: 'cap',
  dependsOn: ['cap.waiting'],
  statements: [
    // Non-attempt kinds (probe, advisor, docs-run) may have no Run.
    `alter table waiting_set alter column run_id drop not null`,
    `create index if not exists waiting_set_run on waiting_set (run_id) where state = 'waiting'`,
    `alter table waiting_set add column if not exists left_at timestamptz`,

    `create table if not exists workspace (
       id              uuid primary key default gen_random_uuid(),
       name            text not null,
       kind            text not null check (kind in ('attempt','docs-run','advisor','probe')),
       impl            text not null check (impl in ('pod','sessionhost-slot')),
       attempt_id      uuid,
       run_id          uuid,
       entry_key       text,
       unit            text,
       size            text not null,
       enlarge_step    int not null default 0,
       resources       jsonb not null,
       image_ref       text not null,
       image_digest    text,
       bundle_ref      text not null,
       host_id         text,
       state           text not null check (state in ('waiting','admitted','creating','pending','ready','terminated',
                         'releasing','destroyed','warm-idle')),
       state_at        timestamptz not null default now(),
       admitted_at     timestamptz not null default now(),
       ready_at        timestamptz,
       released_at     timestamptz,
       release_reason  text,
       oob             jsonb not null default '[]'::jsonb,
       failure_reason  text,
       log_tail_ref    text,
       schema_version  int not null default 1,
       -- implementation columns
       waiting_id       uuid,
       duration_budget_sec int not null default 0,
       killed_for       text,
       claimed          boolean not null default false,
       spec             jsonb,
       host_token_hash  text,
       heartbeat_at     timestamptz,
       dispatch_deadline_at timestamptz,
       cleanup_fail     int not null default 0
     )`,
    `create unique index if not exists workspace_attempt_live on workspace (attempt_id)
       where kind = 'attempt' and attempt_id is not null and state not in ('destroyed','releasing')`,
    // K-082: the name is f(schema, attempt); a destroyed row keeps it, a re-created one reuses it.
    `create unique index if not exists workspace_name_live on workspace (name) where state <> 'destroyed'`,
    `create index if not exists workspace_state on workspace (state)`,
    `create index if not exists workspace_run on workspace (run_id)`,
    `create index if not exists workspace_host on workspace (host_id) where impl = 'sessionhost-slot'`,

    `create table if not exists capacity_pool_lock (id int primary key check (id = 1))`,
    `insert into capacity_pool_lock (id) values (1) on conflict do nothing`,

    `create table if not exists capacity_sample (
       at               timestamptz primary key,
       node_alloc       jsonb,
       other_tenant_req jsonb,
       guaranteed_req   jsonb,
       own_req          jsonb,
       own_working_set  jsonb,
       own_oom_10m      int not null default 0,
       own_evict_10m    int not null default 0,
       node_conditions  text[] not null default '{}',
       oldest_wait_s    int not null default 0,
       per_size_peak    jsonb
     )`,
    `create index if not exists capacity_sample_brin on capacity_sample using brin (at)`,

    `create table if not exists overcommit_level (
       id         int primary key check (id = 1),
       level      numeric(3,2) not null default 1.00,
       state      text not null default 'off' check (state in ('off','stepping','capped')),
       changed_at timestamptz not null default now(),
       reason     text
     )`,
    `insert into overcommit_level (id) values (1) on conflict do nothing`,

    `create table if not exists shed_level (
       id      int primary key check (id = 1),
       level   int not null default 0 check (level between 0 and 4),
       since   timestamptz not null default now(),
       signals jsonb not null default '{}'::jsonb
     )`,
    `insert into shed_level (id) values (1) on conflict do nothing`,

    `create table if not exists image_probe (
       image_ref        text primary key,
       digest           text,
       state            text not null default 'unprobed' check (state in ('unprobed','probing','ok','rejected','failed')),
       reason           text,
       last_probe_at    timestamptz,
       consecutive_fail int not null default 0,
       last_used_at     timestamptz not null default now()
     )`,

    `create table if not exists dependency_cache (
       run_id        uuid not null,
       image_digest  text not null,
       lockfile_hash text not null,
       tree_hash     text not null,
       volume        text not null,
       size_mi       int not null default 0,
       state         text not null check (state in ('filling','ready','cleaning')),
       created_at    timestamptz not null default now(),
       cleaned_at    timestamptz,
       cleanup_fail  int not null default 0,
       primary key (run_id, image_digest, lockfile_hash, tree_hash)
     )`,

    // The Workspace filling the cache (read-write); readers mount read-only once it is gone.
    `alter table dependency_cache add column if not exists filler_workspace uuid`,
    `create table if not exists cleanup_job_state (
       job              text primary key,
       consecutive_fail int not null default 0,
       last_error       text,
       last_ok_at       timestamptz
     )`,

    // ENG ⇢ CAP row edge: execution state of the outbox rows {consumer cap, kind revokeRun}.
    `create table if not exists revoke_log (
       outbox_id bigint primary key references outbox(id),
       run_id    uuid not null,
       state     text not null check (state in ('done','failed')),
       report    jsonb,
       tries     int not null default 1,
       at        timestamptz not null default now()
     )`,

    // ---------- published views ----------
    // external read interface per CAP.md §2 (HAC Run page, ENG deferral cause)
    `create or replace view v_waiting_cause as
       select attempt_id, run_id, cause, entered_at from waiting_set where state = 'waiting'`,
    `create or replace view v_shed_level as select level, since, signals from shed_level where id = 1`,
    // external read interface per CAP.md §2 (VEX classifier)
    `create or replace view v_workspace_oob as
       select attempt_id, oob, failure_reason from workspace where kind = 'attempt' and attempt_id is not null`,
    // external read interface per CAP.md §2 (HLT Q-001 metric)
    `create or replace view workspace_running as
       select attempt_id, ready_at as running_at from workspace where kind = 'attempt' and ready_at is not null`,
  ],
})

// Retention rows (STO §6.1 obligation, FF-25). image_probe and dependency_cache are pruned by CAP's
// own cleanup loop (30 days unused / after cleaned_at).
export const CAP_RETENTION_SCHEMA = registerSchema({
  name: 'cap.retention',
  dependsOn: ['cap', 'sto'],
  statements: [
    `insert into retention_policy (data_class, days, anchor, ref_guard, note)
     values ('cap-workspace', 90, 'done', false, 'CAP workspace rows, 90 d after destroyed (ops only)'),
            ('cap-waiting', 14, 'done', false, 'CAP waiting_set rows, 14 d after leaving waiting'),
            ('cap-samples', 14, 'row-time', false, 'CAP capacity_sample')
     on conflict (data_class) do nothing`,
    `insert into retention_target (data_class, owner, schema_table, time_column, run_column, ticket_column, erase_action, batch)
     values ('cap-workspace', 'cap', 'workspace', 'released_at', null, null, 'delete', 500),
            ('cap-waiting', 'cap', 'waiting_set', 'left_at', null, null, 'delete', 500),
            ('cap-samples', 'cap', 'capacity_sample', 'at', null, null, 'delete', 500)
     on conflict (data_class, schema_table) do nothing`,
  ],
})
