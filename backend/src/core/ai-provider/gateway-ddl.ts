// The model gateway's schema (design record §5, proposal §3.5 and §3.9), run by
// `PostgresAiProviderRepository.onModuleInit` after the two provider tables exist.
//
// Every statement here is ADDITIVE and idempotent, because rollback is "start the previous build on
// the same database" (I-26): the previous build must boot, read and save providers on the widened
// schema. So: no drop, no rename, no column type change, every added column nullable or defaulted,
// and no foreign key into the provider tables (the previous build's `upsert` deletes and re-inserts
// a provider's model rows, which a foreign key or a cascade would turn into lost prices and routes).
// `ddl-additive.spec.ts` checks these rules on the exported strings; `legacy-schema-compat.pg.spec.ts`
// boots the previous build's repository on the result.

// Gateway fields of a provider. `billing` books cost only (verification mode never trusts it);
// `auth_mode = 'cli-login'` marks a subscription-login CLI provider, which the previous build reads
// as an ordinary `claude` row without a credential.
export const AI_PROVIDER_GATEWAY_COLUMNS = `alter table ai_provider
  add column if not exists billing         text        not null default 'paid',
  add column if not exists tools_supported boolean     not null default true,
  add column if not exists proxy_url       text        null,
  add column if not exists budget_usd      numeric     null,
  add column if not exists budget_tokens   bigint      null,
  add column if not exists budget_since    timestamptz null,
  add column if not exists day_budget_usd  numeric     null,
  add column if not exists warn_pct        integer     not null default 80,
  add column if not exists blocked_reason  text        null,
  add column if not exists blocked_at      timestamptz null,
  add column if not exists imported        boolean     not null default false,
  add column if not exists auth_mode       text        null`

// Prices live beside `ai_provider_model`, not in it: the previous build's `upsert` rewrites that
// table's rows with its own columns only, so a price column there would be erased by one save.
export const AI_MODEL_PRICE_TABLE = `create table if not exists ai_model_price (
  provider_id        text    not null,
  model_id           text    not null,
  price_in_per_m     numeric null,
  price_out_per_m    numeric null,
  price_cached_per_m numeric null,
  primary key (provider_id, model_id)
)`

export const AI_PURPOSE_ROUTE_TABLE = `create table if not exists ai_purpose_route (
  purpose_id       text        primary key,
  provider_id      text        not null,
  model_id         text        not null,
  prev_provider_id text        null,
  prev_model_id    text        null,
  imported         boolean     not null default false,
  updated_at       timestamptz not null default now(),
  updated_by       text        not null
)`

// One row per model call: inserted `in-flight` with its reservation at admission (or directly as
// `refused`), updated once at settle. `caller_ref` and `requested_model` never hold a token.
export const AI_CALL_TABLE = `create table if not exists ai_call (
  id               uuid        primary key default gen_random_uuid(),
  started_at       timestamptz not null default now(),
  duration_ms      integer     null,
  wait_ms          integer     null,
  first_output_ms  integer     null,
  caller_kind      text        not null,
  caller_ref       text        not null,
  purpose          text        not null,
  ticket_id        text        null,
  attempt_id       bigint      null,
  job_run_id       bigint      null,
  provider_id      text        null,
  requested_model  text        null,
  model_id         text        null,
  call_class       text        not null,
  tokens_in        integer     null,
  tokens_out       integer     null,
  tokens_cached    integer     null,
  tokens_counted   integer     null,
  tokens_estimated boolean     not null default false,
  cost_usd         numeric     null,
  cost_source      text        null,
  billing          text        null,
  attempts         integer     null,
  outcome          text        not null,
  reason           text        null,
  detail           text        null,
  reserved_tokens  bigint      null,
  reserved_usd     numeric     null,
  reserved_counted bigint      null,
  instance_holder  text        null
)`

// The in-process agent behind a call (id and content version from the agent register); null for a
// Pod or a caller that names none.
export const AI_CALL_AGENT_COLUMNS = [
  'alter table ai_call add column if not exists agent_id text null',
  'alter table ai_call add column if not exists agent_version text null',
]

export const AI_CALL_INDEXES = [
  'create index if not exists ai_call_started_at_idx on ai_call (started_at)',
  'create index if not exists ai_call_ticket_started_idx on ai_call (ticket_id, started_at)',
  'create index if not exists ai_call_attempt_idx on ai_call (attempt_id)',
  `create index if not exists ai_call_in_flight_idx on ai_call (outcome) where outcome = 'in-flight'`,
  'create index if not exists ai_call_agent_idx on ai_call (agent_id, agent_version)',
]

// The one-row settings table (`id = 1`).
export const AI_GATEWAY_SETTING_TABLE = `create table if not exists ai_gateway_setting (
  id                    integer     primary key check (id = 1),
  day_budget_usd        numeric     null,
  verification_mode     boolean     not null default true,
  imported_at           timestamptz null,
  import_report         jsonb       null,
  instance_holder       text        null,
  instance_backend_pid  integer     null,
  instance_heartbeat_at timestamptz null,
  updated_at            timestamptz null,
  updated_by            text        null
)`

/** Every gateway statement, in the order they run. */
export const GATEWAY_DDL: readonly string[] = [
  AI_PROVIDER_GATEWAY_COLUMNS,
  AI_MODEL_PRICE_TABLE,
  AI_PURPOSE_ROUTE_TABLE,
  AI_CALL_TABLE,
  ...AI_CALL_AGENT_COLUMNS,
  ...AI_CALL_INDEXES,
  AI_GATEWAY_SETTING_TABLE,
]
