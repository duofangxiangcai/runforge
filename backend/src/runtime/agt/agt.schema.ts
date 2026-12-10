import { registerSchema } from '../../engine/shell/schema-registry'

// AGT tables (AGT.md L3.1). Retention (D-13.6): admission_audit like the Run record (2 years after the
// Run, 400 days when run_id is null); inprocess_run is conversation-class (90 days after the Run, erased
// by ticket_id). The scorecard view needs VEX / HAC / MGW views and is applied at bootstrap by
// AgtScorecard (agt.scorecard.ts) once they exist.
export const AGT_SCHEMA = registerSchema({
  name: 'agt',
  statements: [
    `create table if not exists admission_audit (
       id          uuid primary key default gen_random_uuid(),
       at          timestamptz not null default now(),
       agent_id    text not null,
       version     text,
       status      text not null check (status in ('registered','exempt','refused')),
       reason      text,
       detail      text not null default '',
       exemption   text,
       run_id      text,
       entry_key   text,
       attempt_id  text,
       usage       text not null
     )`,
    `create index if not exists admission_audit_agent_at on admission_audit (agent_id, at)`,
    `create index if not exists admission_audit_run on admission_audit (run_id)`,
    `create table if not exists inprocess_run (
       id              uuid primary key default gen_random_uuid(),
       agent_id        text not null,
       version         text not null,
       usage           text not null,
       snapshot        jsonb not null,
       state           text not null check (state in ('queued','running','done','refused','failed')),
       queued_at       timestamptz not null default now(),
       started_at      timestamptz,
       ended_at        timestamptz,
       output          jsonb,
       refusal_reasons text[] not null default '{}',
       undo_log        jsonb,
       failure_reason  text,
       run_id          text,
       ticket_id       text,
       action_id       text,
       schema_version  int not null default 1
     )`,
    `create index if not exists inprocess_run_state_queued on inprocess_run (state, queued_at)`,
    `create index if not exists inprocess_run_ticket on inprocess_run (ticket_id)`,
  ],
})
