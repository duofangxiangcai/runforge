import { registerSchema } from '../shell'
import '../shell/engine-common.schema'

// The base LA tables (counter, counter_dedupe, budget_meter, deadline, remind_log) are unit 'la' in
// engine/shell/engine-common.schema.ts. This unit adds what LA publishes on top of them.
export const LA_EXT_SCHEMA = registerSchema({
  name: 'la.ext',
  dependsOn: ['la'],
  statements: [
    // Published view for HLT's Q-019 metric: one row per committed count (LA §2, integration X21).
    `create table if not exists counter_event_log (
       id      bigserial primary key,
       run_id  uuid not null references run(id),
       event   text not null,
       per     text not null,
       per_key text not null,
       value   int not null,
       at      timestamptz not null default now()
     )`,
    `create index if not exists counter_event_log_at on counter_event_log (at)`,
    `create or replace view counter_event as select run_id, event, at from counter_event_log`,
    // Duration budgets need an absolute deadline for remaining() (D-13.12): limit_value is seconds,
    // deadline_at = start + limit, written by setBudget.
    `alter table budget_meter add column if not exists deadline_at timestamptz`,
  ],
})

// Retention rows (STO §6.1 obligation, L0-L1 §2.3): LA's tables live and die with their Run.
export const LA_RETENTION_SCHEMA = registerSchema({
  name: 'la.retention',
  dependsOn: ['la.ext', 'sto'],
  statements: [
    `insert into retention_target (data_class, owner, schema_table, time_column, run_column, ticket_column, erase_action, batch)
     values ('run-records', 'la', 'counter', 'updated_at', 'run_id', null, 'delete', 500),
            ('run-records', 'la', 'counter_dedupe', 'first_at', 'run_id', null, 'delete', 500),
            ('run-records', 'la', 'counter_event_log', 'at', 'run_id', null, 'delete', 500),
            ('run-records', 'la', 'budget_meter', 'breached_at', 'run_id', null, 'delete', 500),
            ('run-records', 'la', 'remind_log', 'day', 'run_id', null, 'delete', 500),
            ('run-records', 'la', 'deadline', 'due_at', 'run_id', null, 'delete', 500)
     on conflict (data_class, schema_table) do nothing`,
  ],
})
