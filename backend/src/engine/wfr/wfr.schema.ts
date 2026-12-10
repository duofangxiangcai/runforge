import { registerSchema } from '../shell'
import '../shell/engine-common.schema'
import '../../edges/sto/sto.schema'

// WFR §8. Append-only versions (WI-1): `resolved`, fingerprints and content_hash never change; one
// `active` per name (partial unique index). run(workflow_name, workflow_version) gets its FK here.
export const WFR_SCHEMA = registerSchema({
  name: 'wfr',
  dependsOn: ['eng'],
  statements: [
    `create table if not exists workflow_source (
       id             uuid primary key default gen_random_uuid(),
       name           text not null,
       origin         text not null check (origin in ('builtin','admin')),
       body           text not null,
       body_hash      text not null,
       submitted_by   text not null,
       submitted_at   timestamptz not null default now(),
       schema_version int not null
     )`,
    `create index if not exists workflow_source_name on workflow_source (name, submitted_at desc)`,
    `create unique index if not exists workflow_source_builtin on workflow_source (origin, name, body_hash)
       where origin = 'builtin'`,
    `create table if not exists workflow_version (
       name                text not null,
       version             int not null,
       source_id           uuid not null references workflow_source(id),
       state               text not null check (state in ('active','superseded')),
       resolved            jsonb not null,
       schema_version      int not null,
       content_hash        text not null,
       plugin_fingerprints jsonb not null,
       agent_versions      jsonb not null,
       published_at        timestamptz not null default now(),
       superseded_at       timestamptz,
       primary key (name, version)
     )`,
    `create unique index if not exists workflow_version_active on workflow_version (name) where state = 'active'`,
    `create index if not exists workflow_version_hash on workflow_version (content_hash)`,
    `create table if not exists version_quarantine (
       source_id    uuid primary key references workflow_source(id),
       name         text not null,
       errors       jsonb not null,
       alert_id     text not null,
       state        text not null check (state in ('open','republished','dismissed')),
       closed_by    text,
       closed_at    timestamptz,
       close_reason text
     )`,
    `create index if not exists version_quarantine_open on version_quarantine (name) where state = 'open'`,
    // WI-1 in the database: only state and superseded_at of a version row may change.
    `create or replace function wfr_version_immutable() returns trigger language plpgsql as $$
     begin
       if new.resolved is distinct from old.resolved or new.content_hash is distinct from old.content_hash
          or new.plugin_fingerprints is distinct from old.plugin_fingerprints
          or new.agent_versions is distinct from old.agent_versions or new.source_id is distinct from old.source_id
          or new.schema_version is distinct from old.schema_version then
         raise exception 'workflow_version rows are append-only (WI-1)';
       end if;
       return new;
     end $$`,
    `do $$ begin
       create trigger workflow_version_immutable before update on workflow_version
         for each row execute function wfr_version_immutable();
     exception when duplicate_object then null; end $$`,
    `do $$ begin
       alter table run add constraint run_workflow_version_fk
         foreign key (workflow_name, workflow_version) references workflow_version(name, version);
     exception when duplicate_object then null; end $$`,
  ],
})

// Retention (WFR §8.4): quarantine rows 90 days after they are closed. Versions are never deleted
// while a Run references them (the FK above); ponytail: superseded zero-Run versions are kept forever,
// add a retention target when the table grows.
export const WFR_RETENTION_SCHEMA = registerSchema({
  name: 'wfr.retention',
  dependsOn: ['wfr', 'sto'],
  statements: [
    `insert into retention_policy (data_class, days, anchor, ref_guard, note)
     values ('wfr-quarantine', 90, 'done', false, 'WFR version_quarantine: 90 d after closed')
     on conflict (data_class) do nothing`,
    `insert into retention_target (data_class, owner, schema_table, time_column, run_column, ticket_column, erase_action, batch)
     values ('wfr-quarantine', 'wfr', 'version_quarantine', 'closed_at', null, null, 'delete', 500)
     on conflict (data_class, schema_table) do nothing`,
  ],
})
