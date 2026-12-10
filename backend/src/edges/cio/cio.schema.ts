import { registerSchema } from '../../engine/shell'
import '../sto/sto.schema'

// CIO §5. Tables in the pinned app schema (like every other component), the cause a closed Postgres
// enum (inv 1). `ci_cause_current` is the one published read path (EXT CiCauseSource); a pipeline
// with no row is `absent` there, never green.
export const CIO_SCHEMA = registerSchema({
  name: 'cio',
  dependsOn: ['sto'],
  statements: [
    `do $$ begin
       create type ci_cause_kind as enum ('green','retry','transient','infra','target-red','code','unclear');
     exception when duplicate_object then null; end $$`,
    `create table if not exists ci_cause (
       pipeline_id    bigint primary key,
       project        text not null,
       sha            text not null,
       ref            text not null,
       mr_iid         int,
       cause          ci_cause_kind not null,
       evidence       jsonb not null,
       reruns         int not null default 0,
       decided_at     timestamptz not null default now(),
       version        int not null default 1,
       schema_version int not null default 1
     )`,
    `create index if not exists ci_cause_project_sha on ci_cause (project, sha)`,
    `create index if not exists ci_cause_mr on ci_cause (mr_iid)`,
    // The branch the pipeline is about: the MR source branch for an MR pipeline, else the pipeline
    // ref. Lets a caller resolve "the CI conclusion of MR !n / branch b" without knowing its head sha.
    `alter table ci_cause add column if not exists source_branch text`,
    `create index if not exists ci_cause_branch on ci_cause (project, source_branch)`,
    `create table if not exists cio_watermark (
       project text primary key,
       at      timestamptz not null
     )`,
    // `jobs` in the shape the flow pack's ci-cause fact carries (EXT CiCauseSource maps it through).
    `create or replace view ci_cause_current as
       select pipeline_id, project, sha, ref, mr_iid, cause, decided_at, version, reruns, evidence, source_branch,
              coalesce((select jsonb_agg(jsonb_build_object('name', j->>'name', 'status', 'failed', 'errorKind', j->>'failureReason'))
                          from jsonb_array_elements(evidence->'failedJobs') j), '[]'::jsonb) as jobs
         from ci_cause`,
    `insert into retention_policy (data_class, days, anchor, ref_guard, note)
     values ('ci-cause', 90, 'row-time', false, 'CIO ci_cause, 90 days after decided_at')
     on conflict (data_class) do nothing`,
    `insert into retention_target (data_class, owner, schema_table, time_column, run_column, ticket_column, erase_action, batch)
     values ('ci-cause', 'cio', 'ci_cause', 'decided_at', null, null, 'delete', 500)
     on conflict (data_class, schema_table) do nothing`,
  ],
})
