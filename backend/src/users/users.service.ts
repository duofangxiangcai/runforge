import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  OnModuleInit,
} from '@nestjs/common'
import { Pool } from 'pg'
import { PG_POOL } from '../core/db/database.module'
import { AuthAccountStore } from '../core/governance/auth-account.store'
import { demoAccounts } from '../core/governance/demo-accounts'
import type { User, UserInput } from './user.model'
import { runIdempotentDdl } from '../core/db/ddl'

// The `users` table is the source of truth (no in-memory mirror): users are a real persistent entity,
// CRUD'd over HTTP and expected to survive a restart, and the routes are not on any synchronous hot
// path — so the repository is genuinely async (the controller awaits it). At bootstrap the table is
// created (idempotent DDL) and seeded with the two demo users when empty.
@Injectable()
export class UsersService implements OnModuleInit, OnApplicationBootstrap {
  private readonly logger = new Logger(UsersService.name)

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly accounts: AuthAccountStore,
  ) {}

  // Table in onModuleInit: notification drains resolve recipients from `users` during bootstrap.
  async onModuleInit(): Promise<void> {
    await this.ensureTables()
  }

  async onApplicationBootstrap(): Promise<void> {
    await this.reconcileRealUsers()
  }

  async findAll(): Promise<User[]> {
    const res = await this.pool.query<User>(
      'select id, name, email, role from users where archived_at is null order by id',
    )
    return res.rows
  }

  async create(input: UserInput): Promise<User> {
    try {
      const res = await this.pool.query<User>(
        `insert into users (name, email, role) values ($1, $2, $3)
         returning id, name, email, role`,
        [input.name, input.email, input.role],
      )
      return res.rows[0]
    } catch (err) {
      throw mapDuplicateEmail(err, input.email)
    }
  }

  // Keep the member directory in step with SSO sign-ins: `project_member` FK-references `users`, so a
  // person who exists only in `auth_user` cannot be picked as a project member. Idempotent by email,
  // and deliberately does NOT update an existing row — the directory is human-editable and should not
  // be overwritten by a login.
  async ensureFromSso(email: string, name: string, role: string): Promise<void> {
    const existing = await this.pool.query('select 1 from users where email = $1', [email])
    if (existing.rowCount === 0) {
      await this.create({ name, email, role })
    }
  }

  // The member row a login account needs, created when no row holds its email yet. Matched the way
  // the `users_email_lower` index matches, case-insensitively, and against archived rows too: a
  // retired member stays retired rather than coming back because the login still exists. Never
  // updates an existing row, for the reason `ensureFromSso` gives. True when a row was created.
  // Race-safe through the unique index rather than a select-then-insert.
  async ensureMember(email: string, name: string, role: string): Promise<boolean> {
    const res = await this.pool.query(
      `insert into users (name, email, role) values ($1, $2, $3) on conflict do nothing`,
      [name, email, role],
    )
    return res.rowCount === 1
  }

  async update(id: number, input: UserInput): Promise<User> {
    let res
    try {
      res = await this.pool.query<User>(
        `update users set name = $1, email = $2, role = $3 where id = $4
         returning id, name, email, role`,
        [input.name, input.email, input.role, id],
      )
    } catch (err) {
      throw mapDuplicateEmail(err, input.email)
    }
    if (res.rowCount === 0) {
      throw new NotFoundException(`User ${id} not found`)
    }
    return res.rows[0]
  }

  // Retirement is a soft-cancel write, not a delete: the governance envelope refuses destructive
  // action names outright, so an audited retirement can only exist as an archive. `project_member`
  // also FK-references this table, and a hard delete took those rows with it (finding F-01).
  // Already-archived rows do not match, so a repeat call is a 404 rather than a silent no-op.
  // The member's login accounts lose their open sessions here and, through
  // `AuthAccountStore.isMemberArchived`, can no longer sign in (local and SSO).
  async remove(id: number): Promise<void> {
    const res = await this.pool.query<{ email: string }>(
      'update users set archived_at = now() where id = $1 and archived_at is null returning email',
      [id],
    )
    if (res.rowCount === 0) {
      throw new NotFoundException(`User ${id} not found`)
    }
    await this.accounts.revokeSessionsOfMember(res.rows[0].email)
  }

  // Public because `project_member.user_id` FK-references this table: ProjectsController has to be
  // able to create it before its own DDL runs, exactly as HandoffEntryController does for `project`.
  // Idempotent, so the extra call is a no-op.
  async ensureTables(): Promise<void> {
    await runIdempotentDdl(
      this.pool,
      `create table if not exists users (
         id    integer generated always as identity primary key,
         name  text not null,
         email text not null,
         role  text not null
       )`,
    )
    // Drop the legacy admin/editor/viewer CHECK so the real workbench role strings (e.g.
    // 'DE Developer') are accepted. The inline check was auto-named users_role_check.
    await this.pool.query(`alter table users drop constraint if exists users_role_check`)
    // Retirement marker (F-01): `remove()` archives instead of deleting, so the roster read filters
    // on this column. Nullable and added after the fact — every existing row is live.
    await this.pool.query(`alter table users add column if not exists archived_at timestamptz`)
    // Email is the identity↔user join key for project membership (DESIGN 2026-06-17-projects-membership):
    // enforce it unique (case-insensitive) so a duplicate can't silently split a user's project access.
    await runIdempotentDdl(
      this.pool,
      `create unique index if not exists users_email_lower on users (lower(email))`,
    )
  }

  // Make the list reflect the REAL workbench accounts (demo-accounts is the single source of truth):
  // drop the legacy placeholder seed and ensure a row for each real account (insert-if-absent by
  // email). Idempotent and safe for user-added rows. Through `ensureMember` rather than a
  // select-then-insert: the boot-time member provisioning writes the same rows from another
  // bootstrap hook, and a row that exists under another spelling of the email (or appears between
  // the select and the insert) then hit the unique index and aborted the boot.
  private async reconcileRealUsers(): Promise<void> {
    await this.pool.query(
      `delete from users where email in ('ada@example.com', 'alan@example.com')`,
    )
    for (const account of demoAccounts) {
      await this.ensureMember(`${account.username}@de.example.com`, account.name, account.role)
    }
    this.logger.log('Reconciled users to the real workbench accounts')
  }
}

// Map a Postgres unique-violation (the lower(email) index) to a 409 so the users page shows a clean
// "email already in use" instead of a raw 500. Any other error is rethrown unchanged.
function mapDuplicateEmail(err: unknown, email: string): unknown {
  if (
    err &&
    typeof err === 'object' &&
    'code' in err &&
    (err as { code?: string }).code === '23505'
  ) {
    return new ConflictException(`Email already in use: ${email}`)
  }
  return err
}
