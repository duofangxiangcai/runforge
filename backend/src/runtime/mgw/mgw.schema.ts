import { registerSchema } from '../../engine/shell/schema-registry'
import '../../edges/sto/sto.schema'

// MGW tables (MGW.md L3.1). Tables live in the app schema like every other component (no separate
// `mgw` schema: views are read unqualified by AGT/SWP/VEX/HAC). Config tables are Admin rows; a
// provider change is rows plus a SecretStore credential, never code (Q-034).
// ponytail: usage_log is a plain table with a BRIN index on `at`, not monthly partitions; partition
// when the 400-day retention delete gets slow.
export const MGW_SCHEMA = registerSchema({
  name: 'mgw',
  // pseudonym_map.expires_at reads STO's v_ticket_retention; erasure reads v_erasure_request.
  dependsOn: ['sto'],
  statements: [
    `create table if not exists purpose (
       name             text primary key,
       protocol         text null check (protocol in ('anthropic','openai')),
       tools            boolean not null default false,
       counts_to_budget boolean not null default false,
       local_only       boolean not null default false,
       enabled          boolean not null default true,
       changed_at       timestamptz not null default now(),
       changed_by       text not null default 'seed'
     )`,
    `create table if not exists provider_route (
       id                         text primary key,
       provider                   text not null,
       model                      text not null,
       protocol                   text not null check (protocol in ('anthropic','openai')),
       region                     text not null,
       endpoint                   text not null,
       credential_ref             text null,
       price_in_per_mtok          numeric(10,4) null,
       price_out_per_mtok         numeric(10,4) null,
       price_cache_read_per_mtok  numeric(10,4) null,
       price_cache_write_per_mtok numeric(10,4) null,
       concurrency                int not null default 4 check (concurrency > 0),
       local                      boolean not null default false,
       supports_cache             boolean not null default false,
       enabled                    boolean not null default true,
       unique (provider, model)
     )`,
    `create table if not exists purpose_route (
       purpose  text not null references purpose(name) on delete cascade,
       model    text not null,
       route_id text not null references provider_route(id) on delete cascade,
       primary key (purpose, model)
     )`,
    // MGW's side of a grant (purposes, models, budgets, permits). The tokens themselves are RNR's
    // rnr_attempt_token (runner/rnr/server/attempt-tokens.ts); MGW wraps grant/verify/revoke.
    `create table if not exists attempt_grant (
       attempt_id           text primary key,
       run_id               text not null,
       ticket_id            text not null,
       entry_key            text not null,
       unit                 text not null,
       agent_id             text not null,
       agent_version        text not null,
       purposes             text[] not null,
       model                text not null,
       inner_reviewer_model text null,
       token_budget         int not null,
       subscription_login   boolean not null default false,
       issued_at            timestamptz not null default now(),
       exp                  timestamptz not null,
       revoked_at           timestamptz null,
       revoke_reason        text null,
       check (exp < issued_at + interval '1 day')
     )`,
    `create index if not exists attempt_grant_run_live on attempt_grant (run_id) where revoked_at is null`,
    `create table if not exists usage_log (
       id                  uuid not null default gen_random_uuid(),
       at                  timestamptz not null default now(),
       purpose             text not null,
       ticket_id           text null,
       run_id              text null,
       entry_key           text null,
       attempt_id          text null,
       unit                text null,
       lane                text null,
       round_key           text null,
       agent_id            text not null,
       agent_version       text not null,
       route_id            text null,
       provider            text null,
       model               text null,
       region              text null,
       tokens_in           int not null default 0,
       tokens_out          int not null default 0,
       tokens_cache_read   int not null default 0,
       tokens_cache_write  int not null default 0,
       cost                numeric(12,6) not null default 0,
       outcome             text not null check (outcome in ('ok','refused')),
       refusal             text null,
       deterministic       boolean not null default false,
       request_hash        bytea null,
       retries             int not null default 0,
       first_output_ms     int null,
       pseudonyms_applied  int not null default 0,
       sample              boolean not null default false,
       sample_hits         jsonb null,
       correlation_id      text not null,
       schema_version      int not null default 1,
       primary key (at, id)
     )`,
    `create index if not exists usage_log_run on usage_log (run_id)`,
    `create index if not exists usage_log_attempt on usage_log (attempt_id)`,
    `create index if not exists usage_log_ticket on usage_log (ticket_id)`,
    `create index if not exists usage_log_at_brin on usage_log using brin (at)`,
    `create index if not exists usage_log_resend on usage_log (attempt_id, request_hash) where deterministic`,
    `create index if not exists usage_log_resend_lane on usage_log (round_key, lane, request_hash) where deterministic`,
    `create table if not exists pseudonym_map (
       ticket_id       text not null,
       kind            text not null check (kind in ('email','phone','person','account')),
       n               int not null,
       pseudonym       text not null,
       original_digest bytea not null,
       original_enc    bytea not null,
       created_at      timestamptz not null default now(),
       expires_at      timestamptz not null,
       primary key (ticket_id, pseudonym),
       unique (ticket_id, kind, original_digest)
     )`,
    `create table if not exists pseudonym_reversal (
       id        uuid primary key default gen_random_uuid(),
       at        timestamptz not null default now(),
       actor     text not null,
       ticket_id text not null,
       pseudonym text not null,
       reason    text not null
     )`,
    `create table if not exists outbound_sample (
       week             date primary key,
       sampled          int not null,
       hits             int not null,
       hit_kinds        jsonb not null,
       detector_version text not null,
       checked_at       timestamptz not null default now()
     )`,
    `create table if not exists spend_ceiling (
       scope      text primary key check (scope = 'account'),
       per_day    numeric(12,2) not null,
       zone       text not null,
       changed_at timestamptz not null default now(),
       changed_by text not null default 'seed'
     )`,
    // Derived every minute by MGW (purpose admission state machine); published as v_purpose_admission.
    `create table if not exists purpose_admission_state (
       purpose  text primary key,
       admitted boolean not null,
       cause    text null,
       since    timestamptz not null default now()
     )`,
    `create or replace view v_usage_by_attempt as
       select attempt_id,
              sum(tokens_in + tokens_cache_read + tokens_cache_write)::bigint as tokens_in,
              sum(tokens_out)::bigint as tokens_out,
              sum(tokens_in + tokens_cache_write + round(tokens_cache_read * 0.1) + tokens_out)::bigint as tokens,
              sum(cost) as cost
         from usage_log where attempt_id is not null group by attempt_id`,
    `create or replace view v_run_cost as
       select run_id, sum(cost) as cost, count(*) filter (where outcome = 'ok') as calls
         from usage_log where run_id is not null group by run_id`,
    `create or replace view v_spend_today as
       select (now() at time zone c.zone)::date as day,
              coalesce((select sum(u.cost) from usage_log u
                         where u.at >= (date_trunc('day', now() at time zone c.zone) at time zone c.zone)), 0) as cost,
              c.per_day as ceiling
         from spend_ceiling c where c.scope = 'account'`,
    `create or replace view v_purpose_admission as
       select purpose, admitted, cause, since from purpose_admission_state`,
    `create or replace view v_attempt_refusals as
       select attempt_id,
              case refusal
                when 'stream-exhausted' then 'transient-exhausted'
                when 'balance-402' then 'balance-exhausted'
                when 'content-filter-403' then 'content-refused'
                when 'model-refusal' then 'content-refused'
                when 'guardrail-rewrite' then 'content-refused'
                when 'resend-refused' then 'content-refused'
                when 'token-invalid' then 'scoped-token-invalid'
                when 'token-scope' then 'scoped-token-invalid'
                when 'tripwire' then 'credential-tripwire'
                when 'same-model' then 'reviewer-not-independent'
                else refusal end as reason,
              deterministic, at
         from usage_log
        where outcome = 'refused' and attempt_id is not null
          and refusal not in ('cost-budget','token-budget','route-busy')`,
  ],
})
