import { registerSchema } from '../shell'
import '../../edges/sto/sto.schema'

// SWP's own additions to the shared unit 'swp' (engine-common.schema.ts): the published views.
export const SWP_VIEWS_SCHEMA = registerSchema({
  name: 'swp.views',
  dependsOn: ['swp'],
  statements: [
    // SAT polls verified kb / GitLab MR events here; SWP never calls SAT (SWP §5).
    `create or replace view webhook_inbox_v as
       select id, source, object_ref, received_at from webhook_inbox`,
    // Q-017: when an awaited fact became observable and what released the Hold (HLT reads it).
    `create table if not exists fact_observed (
       run_id      uuid not null references run(id) on delete cascade,
       hold_id     uuid not null,
       fact        text not null,
       observed_at timestamptz not null default now(),
       via         text not null check (via in ('timer','webhook')),
       primary key (hold_id)
     )`,
  ],
})

// Retention (STO §6.1, class 'webhook-inbox', 14 days = the dedupe window).
export const SWP_RETENTION_SCHEMA = registerSchema({
  name: 'swp.retention',
  dependsOn: ['swp', 'sto'],
  statements: [
    `insert into retention_target (data_class, owner, schema_table, time_column, run_column, ticket_column, erase_action, batch)
     values ('webhook-inbox', 'swp', 'webhook_inbox', 'received_at', null, null, 'delete', 500)
     on conflict (data_class, schema_table) do nothing`,
  ],
})
