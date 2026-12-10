import { registerSchema } from '../../../engine/shell'
import '../../sto/sto.schema'

// EXT.drain additions to the shared unit 'ext.drain' (engine-common.schema.ts).
export const EXT_DRAIN_X_SCHEMA = registerSchema({
  name: 'ext.drain.x',
  dependsOn: ['ext.drain'],
  statements: [
    // The newest outbox_resumed row already applied to this execution (redoEffect, ENG fix-1).
    `alter table effect_execution add column if not exists resumed_id bigint`,
    // effect_outcome_v as EXT §2.5 publishes it: the shell's columns, then outbox_id, run_id, outcome,
    // last_error appended (create or replace view may only append).
    `create or replace view effect_outcome_v as
       select o.*, e.subject_kind, e.subject_id, e.entry_key, e.effect_name, e.idem_key,
              o.execution_id as outbox_id, ob.run_id, o.kind as outcome, e.last_error
         from effect_outcome o
         join effect_execution e on e.id = o.execution_id
         join outbox ob on ob.id = o.execution_id`,
    // One row per finished notification delivery (EXT §5 notification_delivery; that name is taken by the
    // notification module, hence the prefix; append only).
    `create table if not exists effect_notification_delivery (
       id                uuid primary key default gen_random_uuid(),
       execution_id      bigint not null references effect_execution(id),
       audience          jsonb not null,
       audience_fallback boolean not null,
       tries             int not null,
       state             text not null check (state in ('delivered','deliveryFailed')),
       last_error        text,
       created_at        timestamptz not null default now()
     )`,
    `create index if not exists effect_notification_delivery_state on effect_notification_delivery (state)`,
    // "Has ENG consumed outcome <id>" (outcome_consumed = run_history event key 'outcome:<id>').
    `create index if not exists run_history_event_key_lookup on run_history (event_key)`,
  ],
})

// Retention (STO §6.1, class 'outbox', 90 days): the append-only rows. effect_execution keys on the
// immutable outbox row and goes with it (ENG's class).
export const EXT_DRAIN_RETENTION_SCHEMA = registerSchema({
  name: 'ext.drain.retention',
  dependsOn: ['ext.drain.x', 'sto'],
  statements: [
    `insert into retention_target (data_class, owner, schema_table, time_column, run_column, ticket_column, erase_action, batch)
     values ('outbox', 'ext', 'effect_notification_delivery', 'created_at', null, null, 'delete', 500),
            ('outbox', 'ext', 'effect_outcome', 'created_at', null, null, 'delete', 500)
     on conflict (data_class, schema_table) do nothing`,
  ],
})
