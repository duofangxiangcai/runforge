import { registerSchema } from '../../engine/shell'

// PH §8: catalogue metadata mirrored from the image at boot (upsert, never deleted while referenced).
export const PH_SCHEMA = registerSchema({
  name: 'ph',
  statements: [
    `create table if not exists slot_contract (
       slot          text not null check (slot in ('Source','Compiler','Check','Rule','Composer','Locator','Effector','Deriver')),
       major         int  not null check (major >= 1),
       status        text not null check (status in ('live','retiring')),
       owner         text,
       introduced_in text not null,
       primary key (slot, major)
     )`,
    `create table if not exists plugin_catalogue (
       plugin_id      text not null,
       fingerprint    text not null check (fingerprint like 'fp1:%'),
       slot           text not null,
       contract_major int  not null,
       pack           text not null,
       owner          text not null,
       manifest       jsonb not null,
       first_image    text not null,
       last_image     text not null,
       first_seen_at  timestamptz not null default now(),
       primary key (plugin_id, fingerprint),
       foreign key (slot, contract_major) references slot_contract (slot, major)
     )`,
    `create index if not exists plugin_catalogue_live on plugin_catalogue (plugin_id) include (fingerprint, last_image)`,
    `create table if not exists failure_reason (
       element       text not null,
       fingerprint   text not null,
       name          text not null,
       persistence   text not null check (persistence in ('transient','permanent')),
       failure_class text not null check (failure_class in ('agent','infra','infra-resumable','config')),
       counter       text,
       awaits        jsonb,
       standard      boolean not null default false,
       describe      text not null,
       primary key (element, fingerprint, name),
       check ((failure_class = 'infra-resumable') = (awaits is not null))
     )`,
    `create table if not exists fact_type (
       name        text  not null,
       producer    text  not null,
       fingerprint text  not null,
       origin      text  not null check (origin in ('external','harness','agent')),
       schema      jsonb not null,
       primary key (name, fingerprint)
     )`,
    // current_setting(..., true): null instead of an error when the image tag GUC is not set.
    `create or replace view slot_major_census as
       select c.slot, c.major, c.owner,
              count(p.plugin_id) filter (where p.last_image = current_setting('workbench.image_tag', true)) as plugins
       from slot_contract c left join plugin_catalogue p on p.slot = c.slot and p.contract_major = c.major
       group by c.slot, c.major, c.owner`,
  ],
})
