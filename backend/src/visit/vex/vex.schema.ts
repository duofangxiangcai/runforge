import { registerSchema } from '../../engine/shell'

// VEX tables (VEX.md §7) and its published read views. Columns added at implementation (not in §7):
// attempt.station/phase/unit_key/updated_at (view and driver reads), attempt.input_facts (the prepared fact
// bag handed to JDG), attempt.push_next_at (push backoff), attempt.resume_decision (NEW-R3-1: a decision
// from a resume payload, applied before redrive), visit_lease.version_ref (the pinned workflow version).
export const VEX_SCHEMA = registerSchema({
  name: 'vex',
  dependsOn: ['eng', 'sto'],
  statements: [
    `create table if not exists visit_lease (
       entry_key        text        primary key,
       run_id           uuid        not null,
       station          text        not null,
       version_ref      text        not null,
       owner_instance   text        not null,
       state            text        not null check (state in ('owned','handover','orphaned','stalled','released','left')),
       lease_until      timestamptz not null,
       heartbeat_at     timestamptz not null,
       last_progress_at timestamptz not null,
       phase_cursor     jsonb       not null default '{}',
       pending_request  text,
       pending_request_body jsonb,
       route_busy_since timestamptz,
       route_busy_deferrals int     not null default 0,
       input_backoff_until timestamptz,
       version          int         not null default 0,
       schema_version   int         not null default 1
     )`,
    `create index if not exists visit_lease_expiry on visit_lease (lease_until) where state in ('owned','handover','orphaned')`,
    `create index if not exists visit_lease_push on visit_lease (lease_until) where state in ('released','left')`,
    `create table if not exists dispatch_receipt (
       outbox_id   bigint      primary key,
       entry_key   text        not null,
       mode        text        not null check (mode in ('enter','resume','rejudge','cancel')),
       outcome     text        not null check (outcome in ('started','stale','duplicate','done')),
       received_at timestamptz not null default now()
     )`,
    // FIX-CORE 4: 'done' once the resume / rejudge / leave call finished; a failed call deletes its 'started' receipt.
    `alter table dispatch_receipt drop constraint if exists dispatch_receipt_outcome_check`,
    `alter table dispatch_receipt add constraint dispatch_receipt_outcome_check check (outcome in ('started','stale','duplicate','done'))`,
    `create table if not exists visit_status (
       entry_key      text        primary key,
       run_id         uuid        not null,
       status         text        not null check (status in ('running','concluded','held','left')),
       outcome        text        check (outcome in ('accepted','ended')),
       conclusion     jsonb,
       pending_items  jsonb       not null default '[]',
       effect_routes  jsonb       not null default '{}',
       concluded_at   timestamptz,
       ended_at       timestamptz,
       schema_version int         not null default 1
     )`,
    `create table if not exists unit_split (
       entry_key       text   not null,
       phase           text   not null,
       unit_key        text   not null,
       layer           int    not null,
       depends_on      text[] not null default '{}',
       spec            jsonb  not null,
       slice_fp        text   not null,
       source_artifact text   not null,
       primary key (entry_key, phase, unit_key)
     )`,
    `create table if not exists unit_carry_over (
       run_id          uuid        not null,
       station         text        not null,
       phase           text        not null,
       slice_fp        text        not null,
       unit_key        text        not null,
       attempt_id      uuid        not null,
       branch          text        not null,
       branch_sha      text        not null,
       artifacts       jsonb       not null,
       verdict_keys    text[]      not null,
       green_in_entry  text        not null,
       visit_cause     text        not null check (visit_cause in ('pending','accepted','ended-infra','ended-other')),
       accepted        boolean     not null default false,
       updated_at      timestamptz not null default now(),
       primary key (run_id, station, phase, slice_fp)
     )`,
    `create table if not exists attempt (
       id                  uuid        primary key,
       run_id              uuid        not null,
       entry_key           text        not null,
       station             text        not null,
       phase               text        not null,
       unit                text        not null,
       unit_key            text        not null,
       n                   int         not null check (n >= 1),
       state               text        not null check (state in ('queued','provisioning','running','collected','gating','passed','failed','abandoned')),
       manual_state        text        check (manual_state in ('humanAtWork','done','abandoned','claimRevoked')),
       worker              boolean     not null,
       size                text        not null check (size in ('light','heavy','none')),
       memory_override_mi  int,
       memory_step         int,
       workspace_ref       text,
       declaration_snapshot jsonb      not null,
       input_facts         jsonb       not null default '[]',
       agent_id            text,
       agent_fingerprint   text,
       agent_version       text,
       ref_kind            text        not null,
       ref_sha             text,
       peer_heads          jsonb       not null default '[]',
       tree_hashes         jsonb,
       unit_branch         jsonb,
       resume_from         jsonb,
       continuation        boolean     not null default false,
       runner_outcome      text,
       budget_stop         text,
       collect_branch      text check (collect_branch in ('judge','budget','classify','escalate')),
       push_state          text        not null default 'none' check (push_state in ('none','pending','pushed','refused')),
       push_head           text,
       push_bundle_ref     text,
       push_tries          int         not null default 0,
       push_next_at        timestamptz,
       push_refusal        jsonb,
       rejudge_seq         int         not null default 0,
       result_ref          text,
       result_sha256       text,
       escalate            jsonb,
       check_runs          jsonb       not null default '[]',
       verdicts            jsonb       not null default '[]',
       pending_item        jsonb,
       failure_class       text,
       failure_reason      jsonb,
       failure_basis       text,
       failure_evidence    jsonb,
       visible_to_next     boolean,
       out_of_band         text[]      not null default '{}',
       abandon_cause       text,
       follow_up           jsonb,
       resume_decision     jsonb,
       tokens_metered      bigint,
       tokens_self_reported bigint,
       token_backfill      bigint,
       pending_request     text,
       pending_request_body jsonb,
       last_heartbeat_at   timestamptz,
       progress_seq        bigint      not null default 0,
       created_at          timestamptz not null default now(),
       started_at          timestamptz,
       ended_at            timestamptz,
       updated_at          timestamptz not null default now(),
       version             int         not null default 0,
       schema_version      int         not null default 1,
       unique (entry_key, unit, n)
     )`,
    `alter table attempt add column if not exists compiled jsonb`, // the output Compilers' drafts over this Attempt
    `create index if not exists attempt_run on attempt (run_id)`,
    `create index if not exists attempt_live on attempt (entry_key) where state in ('queued','provisioning','running','collected','gating')`,
    `create index if not exists attempt_push_pending on attempt (entry_key) where push_state = 'pending'`,
    `create table if not exists background_task (
       entry_key    text        not null,
       phase        text        not null,
       state        text        not null check (state in ('running','green','red','absent','limit','late','cancelled')),
       tries        int         not null default 0,
       artifact_ref text,
       evidence     jsonb,
       started_at   timestamptz not null default now(),
       updated_at   timestamptz not null default now(),
       primary key (entry_key, phase)
     )`,
    `create table if not exists attempt_transition (
       attempt_id uuid not null, seq int not null, from_state text, to_state text not null,
       cause text not null, at timestamptz not null default now(), primary key (attempt_id, seq)
     )`,
    `create table if not exists journal (
       run_id         uuid        not null,
       seq            bigint      not null,
       entry_key      text        not null,
       attempt_id     uuid,
       kind           text        not null check (kind in ('plan','progress','failure','question','decision','sendback-pin','note','summary')),
       body           jsonb       not null check (octet_length(body::text) <= 4096),
       compacted_into bigint,
       at             timestamptz not null default now(),
       primary key (run_id, seq),
       check (kind <> 'failure' or compacted_into is null)
     )`,
    `create table if not exists clarification_log (
       run_id        uuid        not null,
       question_fp   text        not null,
       unit          text,
       level         smallint    not null check (level between 1 and 4),
       status        text        not null check (status in ('open','answered','undeliverable','deduplicated')),
       target        text,
       question      text        not null,
       answer        text,
       asked_at      timestamptz not null default now(),
       answered_at   timestamptz,
       primary key (run_id, question_fp, level)
     )`,
    `create table if not exists credential_allow (
       run_id         uuid        not null,
       fingerprint    text        not null,
       path           text        not null,
       pattern        text        not null,
       action_record  text        not null,
       at             timestamptz not null default now(),
       primary key (run_id, fingerprint)
     )`,
    `create table if not exists manual_claim (
       attempt_id    uuid        primary key references attempt,
       claimant      text        not null,
       env_names     text[]      not null,
       spec          jsonb       not null,
       window_until  timestamptz not null,
       claim_action  text        not null,
       done_action   text,
       state         text        not null
     )`,

    // ---- published read views (§7) ----
    // external read interface per VEX.md §7 (SWP, STO)
    `create or replace view vex_visit_status as
       select s.entry_key, s.run_id, s.status, s.outcome, s.conclusion, s.pending_items, s.effect_routes,
              s.concluded_at, s.ended_at
         from visit_status s`,
    `create or replace view vex_attempt_view as
       select a.id as attempt_id, a.run_id, a.entry_key, a.station, a.phase, a.unit, a.n, a.state, a.manual_state,
              a.failure_class, a.failure_reason, a.failure_basis,
              a.failure_evidence - 'raw' as failure_evidence,
              a.abandon_cause, a.push_state, l.owner_instance as lease_holder, a.last_heartbeat_at, a.updated_at,
              a.agent_id, a.agent_version,
              (a.state in ('passed','failed') or (a.state = 'gating' and a.collect_branch = 'judge')) as judged,
              (a.state = 'passed') as accepted,
              extract(epoch from (coalesce(a.ended_at, now()) - coalesce(a.started_at, a.created_at)))::int as duration_s,
              a.started_at, a.ended_at, a.created_at
         from attempt a left join visit_lease l on l.entry_key = a.entry_key`,
    `create or replace view vex_visit_executors as
       select distinct a.entry_key, a.agent_id as principal from attempt a where a.agent_id is not null
       union
       select distinct a.entry_key, m.claimant as principal from manual_claim m join attempt a on a.id = m.attempt_id`,
    // external read interface per VEX.md §7 (last-failure Source)
    `create or replace view vex_open_findings as
       select a.run_id, a.entry_key, a.unit, a.id as attempt_id, a.n, a.failure_evidence - 'raw' as evidence, a.ended_at
         from attempt a
        where a.state = 'failed' and a.visible_to_next is true
          and not exists (select 1 from attempt b where b.entry_key = a.entry_key and b.unit = a.unit and b.n > a.n
                                                    and b.state = 'passed')`,

    `insert into retention_target (data_class, owner, schema_table, time_column, run_column, ticket_column, erase_action, batch) values
       ('run-records', 'vex', 'attempt', null, 'run_id', null, 'delete', 500),
       ('run-records', 'vex', 'credential_allow', null, 'run_id', null, 'delete', 500),
       ('transcripts', 'vex', 'journal', null, 'run_id', null, 'delete', 500),
       ('transcripts', 'vex', 'clarification_log', null, 'run_id', null, 'delete', 500),
       ('verdicts', 'vex', 'visit_lease', null, 'run_id', null, 'delete', 500),
       ('verdicts', 'vex', 'visit_status', null, 'run_id', null, 'delete', 500),
       ('verdicts', 'vex', 'unit_carry_over', null, 'run_id', null, 'delete', 500),
       ('outbox', 'vex', 'dispatch_receipt', 'received_at', null, null, 'delete', 500)
     on conflict (data_class, schema_table) do nothing`,
  ],
})
