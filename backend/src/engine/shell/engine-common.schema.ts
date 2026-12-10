import { registerSchema } from './schema-registry'

// Engine-wide tables, columns exactly as the component files' data-model sections:
// ENG §8 (unit 'eng'), LA §6 ('la'), SWP §7 ('swp'), EXT §5 effect_execution/effect_outcome
// ('ext.drain'), CAP §7 waiting_set ('cap.waiting'). Behaviour (who writes what, when) stays with
// the owning component; owners add their own views/extensions as further units.
// Not here: workflow_version (WFR) — run.workflow_version therefore has no FK yet; WFR adds it with
// `alter table run add constraint ...` in its own unit. action_record (HAC), Attempt/Visit (VEX).

export const ENG_SCHEMA = registerSchema({
  name: 'eng',
  statements: [
    `create table if not exists run (
       id                uuid primary key default gen_random_uuid(),
       ticket_ref        text not null,
       ticket_synthetic  boolean not null,
       repo              text not null,
       workflow_name     text not null,
       workflow_version  int not null,
       station           text not null,
       entry_key         text not null,
       visit_seq         int not null,
       state             text not null check (state in ('active','held','done','cancelled')),
       visit_stage       text not null check (visit_stage in ('working','effecting','acting')),
       pending_effects   text[] not null default '{}',
       hold_seq          int not null default 0,
       dispatch_gen      int not null default 0,
       dispatched_gen    int not null default 0,
       projection_due    boolean not null default false,
       terminal_kind     text check (terminal_kind in ('success','abort')),
       version           bigint not null,
       last_event_key    text,
       plan_id           uuid,
       plan_index        int,
       interrupt_request jsonb,
       entry_findings    jsonb,
       deferral_cause    jsonb,
       created_by        text not null,
       created_at        timestamptz not null default now(),
       ended_at          timestamptz,
       schema_version    int not null,
       check ((state = 'done') = (terminal_kind is not null))
     )`,
    `create unique index if not exists run_open_ticket_repo on run (ticket_ref, repo)
       where state in ('active','held')`,
    `create index if not exists run_state_workflow on run (state, workflow_name)`,
    `create index if not exists run_plan on run (plan_id)`,

    `create table if not exists run_history (
       id              bigserial primary key,
       run_id          uuid not null references run(id),
       seq             int not null,
       event_key       text,
       kind            text not null check (kind in ('enter','hold','release','noTransition','fact',
                         'dispatched','deferredFirst','repin','behaviourChange','repeatExpanded',
                         'interruptRequested','comment','cancel','effectRetry','undelivered','planRelay',
                         'phase','effectOutcome','accept')),
       from_station    text,
       to_station      text,
       entry_key       text,
       entered_by_kind text check (entered_by_kind in ('person','engine')),
       entered_by      text,
       ticket_status   text,
       payload         jsonb,
       at              timestamptz not null default now(),
       schema_version  int not null
     )`,
    `create unique index if not exists run_history_seq on run_history (run_id, seq)`,
    `create unique index if not exists run_history_event_key on run_history (run_id, event_key)
       where event_key is not null`,

    `create table if not exists hold (
       id                uuid primary key default gen_random_uuid(),
       run_id            uuid not null references run(id),
       entry_key         text not null,
       reason            text not null check (reason in ('decision','question','limit','failure',
                           'stopped','outOfRepo','awaiting','interrupt')),
       evidence          jsonb not null check (evidence ? 'kind' and evidence ? 'station'
                           and (evidence - 'kind' - 'station' - 'version' - 'entryKey') <> '{}'::jsonb),
       awaits            jsonb,
       release_target    jsonb not null,
       seq               int not null,
       event_key         text,
       since             timestamptz not null default now(),
       released_at       timestamptz,
       released_by_kind  text check (released_by_kind in ('person','sweep','engine','visitLeft','superseded')),
       released_by       text,
       release_record_id uuid,
       schema_version    int not null,
       check ((reason = 'awaiting') = (awaits is not null))
     )`,
    `create unique index if not exists hold_one_open on hold (run_id) where released_at is null`,
    `create unique index if not exists hold_seq on hold (run_id, seq)`,
    `create index if not exists hold_open_reason on hold (reason) where released_at is null`,

    `create table if not exists plan (
       id                 uuid primary key default gen_random_uuid(),
       lead_run_id        uuid unique references run(id),
       status             text not null check (status in ('active','stalled','closed','cancelled')),
       repos              jsonb not null,
       groups             jsonb not null,
       interface_contract jsonb,
       relay              text,
       on_member_hold     text,
       version            bigint not null,
       schema_version     int not null
     )`,
    `create table if not exists plan_member (
       plan_id        uuid not null references plan(id),
       group_id       text not null,
       index          int not null,
       run_id         uuid references run(id),
       repo           text not null,
       role           text not null check (role in ('provider','consumer','sequential')),
       predecessor    text,
       no_run_reason  text check (no_run_reason in ('leadNotDelegated','predecessorNotDone',
                        'repoOutOfScope','repoWithoutBinding')),
       writable_scope jsonb,
       primary key (plan_id, group_id, index),
       check ((run_id is null) = (no_run_reason is not null))
     )`,

    `create table if not exists repeat_instance (
       run_id              uuid not null references run(id),
       repeat_id           text not null,
       expansion_entry_key text not null,
       index               int not null,
       params              jsonb not null,
       state               text not null check (state in ('pending','running','done','failed','compensated')),
       primary key (run_id, repeat_id, expansion_entry_key, index)
     )`,

    `create table if not exists dispatch_hold (
       workflow_name    text primary key,
       is_on            boolean not null, -- ENG 8.6 column "on" (reserved word in SQL)
       reason           text not null check (length(trim(reason)) > 0),
       set_by           text,
       set_at           timestamptz,
       action_record_id uuid
     )`,
    `create table if not exists dispatch_deferral (
       run_id     uuid not null references run(id),
       entry_key  text not null,
       cause      jsonb not null,
       first_seen timestamptz not null default now(),
       last_seen  timestamptz not null default now(),
       rounds     int not null default 1,
       primary key (run_id, entry_key)
     )`,
    // A deferred dispatch keeps its generation, mode and payload so the retry re-sends the same resume (FIX-CORE 3).
    `alter table dispatch_deferral add column if not exists gen int`,
    `alter table dispatch_deferral add column if not exists mode text check (mode in ('enter','resume'))`,
    `alter table dispatch_deferral add column if not exists reopen jsonb`,
    `alter table dispatch_deferral add column if not exists extra jsonb`,

    `create table if not exists throttle_usage (
       throttle  text not null,
       scope_key text not null,
       day       date not null,
       used      int not null default 0,
       primary key (throttle, scope_key, day)
     )`,

    // Immutable after insert (one-way door). Execution state lives in each consumer's own table.
    `create table if not exists outbox (
       id             bigserial primary key,
       consumer       text not null check (consumer in ('ext','vex','cap','eng')),
       kind           text not null check (kind in ('effect','dispatch','rejudge','cancelVisit','revokeRun','notify')),
       subject_kind   text not null check (subject_kind in ('run','plan','pendingItem')),
       subject_id     uuid not null,
       run_id         uuid not null,
       entry_key      text not null,
       bound          text not null default 'visit' check (bound in ('visit','none')),
       effect_name    text not null,
       artifact_hash  text not null default '',
       idem_key       text generated always as (subject_kind || ':' || subject_id::text || '|' || entry_key
                        || '|' || effect_name || '|' || artifact_hash) stored,
       act            jsonb,
       payload        jsonb not null,
       on_fail        jsonb not null,
       not_before     timestamptz not null default now(),
       created_at     timestamptz not null default now(),
       schema_version int not null
     )`,
    `create unique index if not exists outbox_idem_key on outbox (idem_key)`,
    `create index if not exists outbox_consumer_due on outbox (consumer, not_before)`,
    `create index if not exists outbox_run on outbox (run_id)`,
    // The guard that keeps the row immutable: a consumer that tries to mark it is a bug.
    `create or replace function outbox_immutable() returns trigger language plpgsql as $$
     begin raise exception 'outbox rows are immutable (id %)', old.id; end $$`,
    `do $$ begin
       create trigger outbox_no_update before update on outbox for each row execute function outbox_immutable();
     exception when duplicate_object then null; end $$`,
    // Consumers read through this view: `outbox_v o left join <own execution> e on e.outbox_id = o.id
    // where o.consumer = '<me>' and ... for update of o skip locked`.
    `create or replace view outbox_v as select * from outbox`,
    `create table if not exists outbox_cancelled (
       outbox_id bigint primary key references outbox(id),
       at        timestamptz not null default now()
     )`,
    `create table if not exists outbox_resumed (
       id        bigserial primary key,
       outbox_id bigint not null references outbox(id),
       at        timestamptz not null default now()
     )`,
    `create index if not exists outbox_resumed_outbox on outbox_resumed (outbox_id)`,
    `create table if not exists outbox_eng_execution (
       outbox_id          bigint primary key references outbox(id),
       state              text not null default 'pending' check (state in ('pending','done','failed','escalated')),
       tries              int not null default 0,
       run_no             int not null default 1,
       resumed_applied_at timestamptz,
       at                 timestamptz not null default now(),
       error              text
     )`,
  ],
})

export const LA_SCHEMA = registerSchema({
  name: 'la',
  dependsOn: ['eng'],
  statements: [
    `create table if not exists counter (
       run_id         uuid not null references run(id),
       event          text not null check (event in ('agent-failure','downstream-sendback',
                        'readiness-sendback','escalation','panel-round','clarification','lane-no-verdict',
                        'budget-kill','inner-revision','infra-retry','pressure-requeue','takeover',
                        'input-read','effect-retry')),
       per            text not null check (per in ('attempt','visit','unit','run','chain','artifact')),
       per_key        text not null,
       raw            int not null default 0,
       free           int not null,
       limit_value    int not null,
       reached_at     timestamptz,
       last_class     text,
       updated_at     timestamptz not null default now(),
       schema_version int not null,
       primary key (run_id, event, per, per_key)
     )`,
    `create table if not exists counter_dedupe (
       run_id     uuid not null references run(id),
       event      text not null,
       dedupe_key text not null,
       first_at   timestamptz not null default now(),
       primary key (run_id, event, dedupe_key)
     )`,
    `create table if not exists budget_meter (
       scope_kind  text not null check (scope_kind in ('attempt','lane','run')),
       scope_key   text not null,
       kind        text not null check (kind in ('tokens','cost','duration','readingTime','context')),
       run_id      uuid not null references run(id),
       limit_value numeric not null,
       breached_at timestamptz,
       raised_by   text,
       raised_at   timestamptz,
       primary key (scope_kind, scope_key, kind)
     )`,
    `create table if not exists deadline (
       id             uuid primary key default gen_random_uuid(),
       run_id         uuid references run(id),
       subject        jsonb not null,
       after          interval not null,
       due_at         timestamptz not null,
       on_expire      text not null check (on_expire in ('remind','dispose')),
       dispose        text,
       audience       jsonb not null,
       state          text not null default 'scheduled'
                        check (state in ('scheduled','reminded','suppressed','disposed','cancelled')),
       fired_count    int not null default 0,
       schema_version int not null
     )`,
    `create index if not exists deadline_due on deadline (due_at)
       where state in ('scheduled','reminded','suppressed')`,
    `create table if not exists remind_log (
       run_id      uuid not null references run(id),
       day         date not null,
       deadline_id uuid not null references deadline(id),
       primary key (run_id, day)
     )`,
  ],
})

export const SWP_SCHEMA = registerSchema({
  name: 'swp',
  dependsOn: ['eng'],
  statements: [
    `create table if not exists sweep_slot (
       slot_key           text primary key,
       run_id             uuid references run(id) on delete cascade,
       next_due_at        timestamptz not null default now(),
       wake               boolean not null default false,
       lease_until        timestamptz,
       leased_by          text,
       last_round_at      timestamptz,
       last_error         text,
       last_error_at      timestamptz,
       no_progress_since  timestamptz,
       consecutive_errors int not null default 0,
       outcome_hw         bigint not null default 0,
       timer_factor       int not null default 1,
       check (slot_key ~ '^(run:[0-9a-f-]{36}|intake:.+)$')
     )`,
    `create index if not exists sweep_slot_due on sweep_slot (next_due_at) where not wake`,
    `create index if not exists sweep_slot_wake on sweep_slot (wake) where wake`,
    `create table if not exists sweep_source_health (
       subject              text not null,
       cause                text not null,
       consecutive_failures int not null default 0,
       first_failed_at      timestamptz,
       last_failed_at       timestamptz,
       primary key (subject, cause)
     )`,
    `create table if not exists webhook_inbox (
       id          bigserial primary key,
       source      text not null,
       dedupe_key  text not null,
       object_ref  text not null,
       object_seq  bigint,
       received_at timestamptz not null default now(),
       payload     jsonb not null
     )`,
    `create unique index if not exists webhook_inbox_dedupe on webhook_inbox (source, dedupe_key)`,
    `create index if not exists webhook_inbox_received on webhook_inbox (received_at)`,
    `create table if not exists webhook_hw (
       source     text not null,
       object_ref text not null,
       max_seq    bigint not null,
       primary key (source, object_ref)
     )`,
    `create table if not exists sweep_lease (
       id     int primary key check (id = 1),
       holder text,
       until  timestamptz
     )`,
    `create table if not exists sweep_read_usage (
       run_id  uuid not null references run(id) on delete cascade,
       day     date not null,
       subject text not null,
       reads   int not null default 0,
       primary key (run_id, day, subject)
     )`,
  ],
})

export const EXT_DRAIN_SCHEMA = registerSchema({
  name: 'ext.drain',
  dependsOn: ['eng'],
  statements: [
    // One row per outbox entry of consumer 'ext' (kind effect | notify); id = outbox id.
    `create table if not exists effect_execution (
       id              bigint primary key references outbox(id),
       idem_key        text not null unique,
       bound           text not null,
       kind            text not null check (kind in ('effect','notify')),
       subject_kind    text not null,
       subject_id      uuid not null,
       entry_key       text not null,
       effect_name     text not null,
       breaker_subject text not null,
       state           text not null default 'pending' check (state in ('pending','inFlight','confirming',
                         'done','refused','held','failed','cancelled','dropped','delivered','deliveryFailed')),
       tries           int not null default 0,
       next_attempt_at timestamptz not null default now(),
       attempt_token   uuid,
       last_outcome_id bigint,
       last_error      text,
       external_ref    text,
       started_at      timestamptz,
       finished_at     timestamptz,
       drop_reason     text,
       schema_version  int not null
     )`,
    `create index if not exists effect_execution_due on effect_execution (state, next_attempt_at)`,
    `create index if not exists effect_execution_subject on effect_execution (subject_id)`,
    `create table if not exists effect_outcome (
       id             bigserial primary key,
       execution_id   bigint not null references effect_execution(id),
       kind           text not null check (kind in ('applied','applied-by-operator','transient','mismatch',
                        'refused','holdAtOnce','escalate','dropped')),
       failure_reason text,
       needs_rebase   boolean not null default false,
       try            int not null,
       evidence       jsonb not null default '{}',
       created_at     timestamptz not null default now()
     )`,
    `create index if not exists effect_outcome_execution on effect_outcome (execution_id)`,
    `create index if not exists effect_outcome_created on effect_outcome (created_at)`,
    // effect_outcome_v is EXT.drain's published view; its one definition is unit 'ext.drain.x'
    // (edges/ext/drain/drain.schema.ts). A second, narrower copy here failed on a widened view
    // ("cannot drop columns from view") whenever this unit re-ran.
  ],
})

export const CAP_WAITING_SCHEMA = registerSchema({
  name: 'cap.waiting',
  dependsOn: ['eng'],
  statements: [
    `create table if not exists waiting_set (
       id          uuid primary key default gen_random_uuid(),
       kind        text not null,
       run_id      uuid not null references run(id),
       attempt_id  uuid,
       request     jsonb not null,
       entered_at  timestamptz not null default now(),
       size_level  int not null default 0,
       kind_rank   int not null,
       state       text not null default 'waiting' check (state in ('waiting','admitted','abandoned','busy')),
       cause       text,
       cause_at    timestamptz,
       deadline_at timestamptz
     )`,
    `create unique index if not exists waiting_set_attempt on waiting_set (attempt_id) where state = 'waiting'`,
    `create index if not exists waiting_set_queue on waiting_set (state, kind_rank, entered_at)`,
  ],
})
