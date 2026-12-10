import { registerSchema } from '../../../engine/shell'

// EXT.ports tables (EXT §5). The drain's tables (effect_execution, effect_outcome) are unit
// 'ext.drain' in engine/shell/engine-common.schema.ts. Same pinned app schema as every other table
// (DB_SCHEMA), not a separate `ext` schema: the deployment isolates by DB_SCHEMA.
export const EXT_PORTS_SCHEMA = registerSchema({
  name: 'ext.ports',
  statements: [
    // Last breaker transition per subject; restart starts from it (window counters start empty).
    `create table if not exists breaker_state (
       subject          text primary key,
       state            text not null check (state in ('closed','open','halfOpen')),
       since            timestamptz not null default now(),
       outage_window_id text
     )`,
    // Per-subject override of the retry budget (default ratio 0.10, floor 3 per minute).
    `create table if not exists retry_budget (
       subject       text primary key,
       ratio         numeric not null default 0.10,
       floor_per_min int not null default 3
     )`,
    // Per-Attempt GitLab deploy tokens (D-13.1). Only the GitLab token id is stored, never the value.
    `create table if not exists clone_credential_grant (
       id              uuid primary key default gen_random_uuid(),
       attempt_id      uuid not null,
       run_id          uuid not null,
       project         text not null,
       gitlab_token_id bigint not null,
       expires_at      timestamptz not null,
       state           text not null check (state in ('issued','revokePending','revoked','expired')),
       revoked_at      timestamptz,
       created_at      timestamptz not null default now()
     )`,
    `create index if not exists clone_credential_grant_run_open
       on clone_credential_grant (run_id) where state in ('issued','revokePending')`,
    `create index if not exists clone_credential_grant_attempt
       on clone_credential_grant (attempt_id)`,
    // Last successful projection per ticket: projection is monotone per ticket (K-229).
    `create table if not exists ticket_projection (
       ticket_ref   text primary key,
       round        int not null,
       state        text not null,
       projected_at timestamptz not null default now()
     )`,
    // Deleted-ticket marks from the per-round probe (07 out-of-model 'ticket deleted 404').
    `create table if not exists ticket_mark (
       ticket_ref    text primary key,
       deleted       boolean not null,
       since         timestamptz,
       last_probe_at timestamptz not null default now()
     )`,
    `create or replace view v_ticket_mark as
       select ticket_ref, deleted, since from ticket_mark`,
    // WikiPort.write authorisations (K-380): an effect_execution id is accepted for one idem_key and
    // is consumed by the write it authorised.
    `create table if not exists wiki_authorization (
       authorization_id bigint primary key,
       idem_key         text not null,
       page             text not null,
       revision         text not null,
       consumed_at      timestamptz not null default now()
     )`,
    // One authorisation, consumed once per page (a doc change writes several pages in one Effect).
    `alter table wiki_authorization drop constraint if exists wiki_authorization_pkey`,
    `create unique index if not exists wiki_authorization_id_page on wiki_authorization (authorization_id, page)`,
  ],
})
