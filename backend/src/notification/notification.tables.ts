import { runIdempotentDdl, type DdlRunner } from '../core/db/ddl'

// Five tables, created the way every store in this repository creates its own: `create table if not
// exists` at bootstrap, because there is no migration framework and no seed step (see the note in
// compose.yaml). That is also why columns no first-release feature reads are created now — adding
// one later is a hand-written migration nobody scheduled.
export async function ensureNotificationTables(runner: DdlRunner): Promise<void> {
  // One row per publish(). The audience is a DESCRIPTOR, not a list: an announcement to eighty
  // people must not write eighty rows inside an approval timeout's transaction.
  await runIdempotentDdl(
    runner,
    `create table if not exists notification (
       id          uuid primary key default gen_random_uuid(),
       kind        text not null,
       dedupe_key  text not null,
       audience    jsonb not null,
       subject     jsonb not null,
       link        text,
       actor       jsonb,
       severity    text,
       tags        text[] not null default '{}',
       payload     jsonb not null default '{}',
       expanded_at timestamptz,
       channels    text[],
       created_at  timestamptz not null default now()
     )`,
  )
  // Added after the table already existed in deployed databases: the CREATE above only reaches a
  // fresh database, so a separate idempotent ALTER is what actually delivers the column everywhere
  // else. `runIdempotentDdl` tolerates 42701 (duplicate_column) for exactly this pattern — see its
  // comment in `core/db/ddl.ts`.
  await runIdempotentDdl(
    runner,
    `alter table notification add column if not exists expanded_at timestamptz`,
  )
  // A per-event narrowing of the kind's own channels (WP-40.10 fix round 1). Null, not '{}': null
  // means "no override, the kind's defaults apply", and an empty array would be indistinguishable
  // from a producer that meant to address zero channels, which no producer today does.
  await runIdempotentDdl(
    runner,
    `alter table notification add column if not exists channels text[]`,
  )
  // The dedupe guarantee. The sweep tick re-runs, so a producer publishes the same ending again on
  // its next pass; without this the inbox grows a pile of one event.
  await runIdempotentDdl(
    runner,
    `create unique index if not exists notification_dedupe_key on notification (dedupe_key)`,
  )
  // claimDue's "never expanded" branch, oldest first: the partial index holds only the unexpanded
  // backlog (empty in steady state), so the drain no longer scans the never-pruned table.
  await runIdempotentDdl(
    runner,
    `create index if not exists notification_unexpanded
       on notification (created_at) where expanded_at is null`,
  )

  // One row per recipient per channel. Per channel because reaching the inbox and failing to reach
  // Teams is two outcomes, and one status spanning them hides whichever one matters.
  await runIdempotentDdl(
    runner,
    `create table if not exists notification_delivery (
       id              uuid primary key default gen_random_uuid(),
       notification_id uuid not null references notification(id) on delete cascade,
       subscriber_id   text not null,
       channel         text not null,
       status          text not null,
       attempts        integer not null default 0,
       next_attempt_at timestamptz,
       last_error      text,
       created_at      timestamptz not null default now(),
       updated_at      timestamptz not null default now(),
       unique (notification_id, subscriber_id, channel)
     )`,
  )
  await runIdempotentDdl(
    runner,
    `create index if not exists notification_delivery_due
       on notification_delivery (status, next_attempt_at)`,
  )

  // The inbox item. seen and read are separate columns with separate timestamps: listing sets seen,
  // only acting sets read, and collapsing them makes scrolling past an item indistinguishable from
  // having dealt with it.
  await runIdempotentDdl(
    runner,
    `create table if not exists notification_message (
       id              uuid primary key default gen_random_uuid(),
       notification_id uuid not null references notification(id) on delete cascade,
       subscriber_id   text not null,
       seen            boolean not null default false,
       read            boolean not null default false,
       archived        boolean not null default false,
       first_seen_at   timestamptz,
       last_seen_at    timestamptz,
       last_read_at    timestamptz,
       archived_at     timestamptz,
       snoozed_until   timestamptz,
       completed_at    timestamptz,
       cta             jsonb not null default '[]',
       actor           jsonb,
       avatar          text,
       severity        text,
       tags            text[] not null default '{}',
       created_at      timestamptz not null default now(),
       unique (notification_id, subscriber_id)
     )`,
  )
  // The inbox's one hot query: this person's list, newest first.
  await runIdempotentDdl(
    runner,
    `create index if not exists notification_message_inbox
       on notification_message (subscriber_id, archived, created_at desc)`,
  )

  // Three levels. `subscriber_id` is null at workflow_resource (it is the kind's own default) and
  // `kind` is null at subscriber_global (it is the person's blanket setting).
  await runIdempotentDdl(
    runner,
    `create table if not exists notification_preference (
       id            uuid primary key default gen_random_uuid(),
       level         text not null,
       subscriber_id text,
       kind          text,
       preferences   jsonb not null,
       updated_at    timestamptz not null default now(),
       updated_by    text not null
     )`,
  )
  // coalesce, because a unique index treats NULLs as distinct and would let the same level be
  // written twice.
  await runIdempotentDdl(
    runner,
    `create unique index if not exists notification_preference_level
       on notification_preference (level, coalesce(subscriber_id, ''), coalesce(kind, ''))`,
  )

  // Append-only and RETAINED, with no foreign key: it has to survive the row it explains. Delivery
  // rows are pruned once terminal; this is what still answers "why did this never arrive".
  await runIdempotentDdl(
    runner,
    `create table if not exists notification_execution_detail (
       id              uuid primary key default gen_random_uuid(),
       notification_id uuid not null,
       delivery_id     uuid,
       subscriber_id   text not null,
       channel         text not null,
       status          text not null,
       detail          text not null,
       is_retry        boolean not null default false,
       raw             text,
       created_at      timestamptz not null default now()
     )`,
  )
  await runIdempotentDdl(
    runner,
    `create index if not exists notification_execution_detail_notification
       on notification_execution_detail (notification_id, created_at)`,
  )
}
