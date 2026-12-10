import { userRef } from '../logging/user-ref'
import { randomBytes } from 'node:crypto'
import { Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common'
import { Pool } from 'pg'
import { PG_POOL } from '../db/database.module'
import { ADMIN_ROLE, demoAccounts } from './demo-accounts'
import { AuthService } from './auth.service'
import { runIdempotentDdl } from '../db/ddl'
import { AGENT_ROLE, type Identity, type Side } from './identity'
import { hashPassword, verifyPassword } from './password-hash'
import { memberEmailFor } from '../../notification/audience-resolution'

// Postgres' undefined_table.
const UNDEFINED_TABLE = '42P01'

// The signed-in user's public profile — what login returns to the client. Deliberately omits the
// password.
export interface AuthAccountProfile {
  username: string
  name: string
  role: string
  side: Side
  // Set for SSO accounts (equals the verified email); left unset for demo/local accounts, which have
  // no corresponding ERPNext identity. See Identity.email for why creator-comparisons must use this,
  // never `username`.
  email?: string
}

interface AuthUserRow extends Omit<AuthAccountProfile, 'email'> {
  password: string
  auth_source: string
  email: string | null
}

// Persists the login accounts in the team Postgres `auth_user` table and verifies a username/password
// at login. Local passwords are stored as scrypt hashes (`password-hash.ts`, L-0121). A row still
// holding plaintext — written before hashing existed, or straight into the table by hand — is hashed
// in place at bootstrap, and one that appears later still verifies once and is hashed on that login.
// Genuinely async + DB-of-record (login is not on a synchronous hot path), seeded from the single
// `demoAccounts` source at bootstrap.
@Injectable()
export class AuthAccountStore implements OnApplicationBootstrap {
  private readonly logger = new Logger(AuthAccountStore.name)
  private bootstrapped: Promise<void> | undefined
  // A hash of a random throwaway password, for verify() to check against when there is no local row.
  private dummy: Promise<string> | undefined

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly auth: AuthService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.ready()
  }

  // The table exists and the demo seed (when switched on) has run. Once per process, whoever asks
  // first: the member provisioning (`auth/member-provisioning.ts`) has to read the accounts at boot,
  // and Nest does not promise that this store's own bootstrap hook has run before that one.
  ready(): Promise<void> {
    this.bootstrapped ??= (async () => {
      await this.ensureTable()
      await this.seedIfEmpty()
      await this.hashPlaintextPasswords()
    })()
    return this.bootstrapped
  }

  // Every login account with what its member row in `users` is made from: the username and stored
  // email the inbox finds that row by (`memberEmailFor`), and the server-held name and role a
  // provisioned row starts with. Local and SSO accounts alike; the caller decides what each needs.
  async membershipAccounts(): Promise<MembershipAccount[]> {
    const { rows } = await this.pool.query<{
      username: string
      name: string
      role: string
      email: string | null
      auth_source: string
    }>('select username, name, role, email, auth_source from auth_user order by username')
    return rows.map((r) => ({
      username: r.username,
      name: r.name,
      role: r.role,
      email: r.email,
      authSource: r.auth_source,
    }))
  }

  // Open a server-side session for a profile that has just been verified (a password check above, or
  // an SSO callback through `upsertSsoAccount`) and return its bearer token. The only way a token
  // comes into being: nothing is registered at boot, and no token is derivable from a user name.
  openSession(profile: AuthAccountProfile): string {
    return this.auth.issueSession(identityOfProfile(profile))
  }

  // Validate a login. Returns the public profile when the password matches the stored hash (or a
  // legacy plaintext value, which is then hashed in place), otherwise null — the caller maps null to a
  // 401 with no field-level leak.
  async verify(username: string, password: string): Promise<AuthAccountProfile | null> {
    const res = await this.pool.query<AuthUserRow>(
      'select username, password, name, role, side, auth_source, email from auth_user where username = $1',
      [username],
    )
    const row = res.rows[0]
    if (row?.auth_source !== 'local') {
      // Spend one scrypt anyway, so an unknown or SSO username answers no faster than a wrong
      // password on a real one (a timing oracle for which usernames exist).
      await verifyPassword(await this.dummyHash(), password)
      return null
    }
    const { ok, legacy } = await verifyPassword(row.password, password)
    if (!ok) return null
    // An archived member signs in no more. The same null as a wrong password, so the 401 says
    // nothing about the account.
    if (await this.isMemberArchived(row)) return null
    if (legacy) {
      // The login succeeds whether or not the upgrade is written: the bootstrap pass or the next
      // login retries it.
      await this.hashPlaintextPassword(row.username, row.password).catch((err: unknown) =>
        this.logger.warn(
          { userRef: userRef(row.username) },
          `Could not hash the plaintext password of a login account: ${String(err)}`,
        ),
      )
    }
    return toProfile(row)
  }

  // Whether the member row this account is found under (`memberEmailFor`) has been archived on the
  // Users page. Retiring a member retires their login; the unique `users_email_lower` index means
  // one row per email, archived or not. An account with no member row at all is not archived.
  // Without a `users` table yet (its module creates it at boot) there is no archived member either.
  async isMemberArchived(account: { username: string; email?: string | null }): Promise<boolean> {
    try {
      const { rowCount } = await this.pool.query(
        'select 1 from users where lower(email) = $1 and archived_at is not null',
        [memberEmailFor(account)],
      )
      return (rowCount ?? 0) > 0
    } catch (error) {
      if ((error as { code?: string }).code === UNDEFINED_TABLE) return false
      throw error
    }
  }

  // Close every open session of the login accounts behind a member email: what archiving the
  // member (`UsersService.remove`) calls so the retirement takes effect now, not at session expiry.
  async revokeSessionsOfMember(email: string): Promise<void> {
    const target = email.toLowerCase()
    for (const account of await this.membershipAccounts()) {
      if (memberEmailFor(account) === target) this.auth.revokeUser(account.username)
    }
  }

  private dummyHash(): Promise<string> {
    this.dummy ??= hashPassword(randomBytes(16).toString('hex'))
    return this.dummy
  }

  // Replace one row's plaintext password with its hash. Guarded on the plaintext it was computed
  // from, so it is idempotent (a row already hashed — by another instance, or a second login racing
  // this one — no longer matches and is left alone) and never overwrites a password changed meanwhile.
  private async hashPlaintextPassword(username: string, plaintext: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `update auth_user set password = $1
        where username = $2 and auth_source = 'local' and password = $3`,
      [await hashPassword(plaintext), username, plaintext],
    )
    return rowCount === 1
  }

  // The bootstrap pass: every local row whose password is not yet in the hashed form gets hashed, so
  // no plaintext stays at rest waiting for a login that may never come. A hashed row is never
  // selected. Best-effort: a failure is logged and leaves the row to the login-time upgrade, rather
  // than stopping the backend from booting.
  private async hashPlaintextPasswords(): Promise<void> {
    try {
      const { rows } = await this.pool.query<{ username: string; password: string }>(
        `select username, password from auth_user
          where auth_source = 'local' and password not like 'scrypt$%'`,
      )
      let hashed = 0
      for (const row of rows) {
        if (await this.hashPlaintextPassword(row.username, row.password)) hashed++
      }
      if (hashed > 0) this.logger.log(`Hashed ${hashed} plaintext login password(s)`)
    } catch (err) {
      this.logger.warn(`Hashing plaintext login passwords failed: ${String(err)}`)
    }
  }

  // The identity of an account the web SSO login already provisioned, or null. Read-only: a token
  // presented to the MCP lane (`gateway/mcp/mcp-bearer.ts`) maps to the account the web login maps
  // to, and never creates one or rewrites its role.
  async findSsoIdentity(username: string): Promise<Identity | null> {
    await this.ready()
    const res = await this.pool.query<AuthUserRow>(
      "select username, name, role, side, email from auth_user where username = $1 and auth_source = 'sso'",
      [username],
    )
    const row = res.rows[0]
    // An archived member is refused on the MCP lane too, with the same shared check as the logins.
    if (!row || (await this.isMemberArchived(row))) return null
    return identityOfProfile(toProfile(row))
  }

  private async ensureTable(): Promise<void> {
    await runIdempotentDdl(
      this.pool,
      `create table if not exists auth_user (
         username text primary key,
         password text not null,
         name     text not null,
         role     text not null,
         side     text not null check (side in ('CN', 'DE'))
       )`,
    )
    await runIdempotentDdl(
      this.pool,
      `alter table auth_user add column if not exists auth_source text not null default 'local'`,
    )
    await runIdempotentDdl(this.pool, `alter table auth_user add column if not exists email text`)
    await runIdempotentDdl(this.pool, `alter table auth_user add column if not exists groups text`)
    await runIdempotentDdl(
      this.pool,
      `alter table auth_user add column if not exists last_login_at timestamptz`,
    )
  }

  // Auto-provision (or refresh) a user authenticated via SSO. The role and the side are computed by
  // the caller from the Keycloak `groups` claim and are authoritative on EVERY login — an existing SSO row IS
  // downgraded when its groups stop mapping to a privileged role. That is deliberate: revocation has
  // to close the loop. Local rows never reach this method and keep their seeded role — enforced by the
  // `where auth_source = 'sso'` guard below, not merely by the seeded local usernames having no `@`
  // (a future email-shaped local account must not be silently rewritten by a colliding SSO sign-in).
  // Does not set `email` — the ERPNext identity is resolved separately (a live whoami call against
  // the user's own configured ERPNext credential), not derived from the SSO claim.
  async upsertSsoAccount(input: {
    username: string
    name: string
    side: Side
    role: string
    groups: string[]
  }): Promise<AuthAccountProfile> {
    const res = await this.pool.query<AuthUserRow>(
      `insert into auth_user (username, password, name, role, side, auth_source, groups, last_login_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (username) do update set
         name = excluded.name,
         role = excluded.role,
         side = excluded.side,
         groups = excluded.groups,
         last_login_at = excluded.last_login_at
       where auth_user.auth_source = 'sso'
       returning username, name, role, side, email`,
      [
        input.username,
        '!sso-no-login',
        input.name,
        input.role,
        input.side,
        'sso',
        JSON.stringify(input.groups),
        new Date().toISOString(),
      ],
    )
    const row = res.rows[0]
    // The `where` guard makes a collision with a local row (same username, auth_source = 'local')
    // update zero rows, so `returning` yields nothing. Throw rather than pass an undefined row to
    // toProfile: the caller (OidcController#callback) already wraps this in a catch-all that turns any
    // throw into the generic denied redirect — an SSO login must never silently take over a local
    // account.
    if (!row) {
      throw new Error(`sso upsert refused: ${input.username} is a local account`)
    }
    const profile = toProfile(row)
    // The role an SSO login computes is authoritative, and sessions resolve the role per request, so
    // writing it here is what makes a downgrade reach the user's sessions that are already open.
    this.auth.updateProfile(identityOfProfile(profile))
    return profile
  }

  // Re-derive every SSO account's role from its stored groups through `roleOf` (the Admin's current
  // group -> role mapping), write the ones that changed, and put them into the profile cache, so a
  // mapping change reaches that person's open sessions at once rather than at their next login.
  // Local accounts keep their seeded role (the `auth_source = 'sso'` guard, as in upsertSsoAccount).
  // Returns how many accounts changed. The groups are as of each account's last login; the next
  // login refreshes them as before. Each write is guarded on the groups it was computed from, so a
  // login that changed them in between keeps the role that login computed.
  async applyRoleMapping(roleOf: (groups: string[]) => string): Promise<number> {
    let changed = 0
    for (const row of await this.ssoRows()) {
      const role = roleOf(parseGroups(row.groups))
      if (role === row.role) continue
      const { rowCount } = await this.pool.query(
        `update auth_user set role = $1
          where username = $2 and auth_source = 'sso' and groups is not distinct from $3`,
        [role, row.username, row.groups],
      )
      if (rowCount !== 1) continue
      this.auth.updateProfile(identityOfProfile(toProfile({ ...row, role })))
      changed++
    }
    return changed
  }

  // How many accounts would hold the Admin role under `roleOf` (a proposed mapping): the SSO
  // accounts it makes Admin from their stored groups, plus the local Admins, whose role no mapping
  // touches. The guard that keeps one mapping change from locking every Admin out.
  async adminsUnder(roleOf: (groups: string[]) => string): Promise<number> {
    const sso = (await this.ssoRows()).filter(
      (row) => roleOf(parseGroups(row.groups)) === ADMIN_ROLE,
    ).length
    const { rows } = await this.pool.query<{ username: string }>(
      "select username from auth_user where auth_source <> 'sso' and role = $1",
      [ADMIN_ROLE],
    )
    return sso + rows.length
  }

  private async ssoRows(): Promise<Array<AuthUserRow & { groups: string | null }>> {
    const { rows } = await this.pool.query<AuthUserRow & { groups: string | null }>(
      "select username, name, role, side, email, groups from auth_user where auth_source = 'sso'",
    )
    return rows
  }

  // The read behind the (read-only) account list on the Users page: who has signed in, from where,
  // carrying which groups, and what that computed out to.
  async listAccounts(): Promise<AccountListItem[]> {
    const { rows } = await this.pool.query<AccountRow>(
      `select ${ACCOUNT_COLUMNS} from auth_user order by username`,
    )
    return rows.map(toAccountListItem)
  }

  // One person's row, same columns as listAccounts; null when they have never signed in.
  async accountOf(username: string): Promise<AccountListItem | null> {
    const { rows } = await this.pool.query<AccountRow>(
      `select ${ACCOUNT_COLUMNS} from auth_user where username = $1`,
      [username],
    )
    return rows[0] ? toAccountListItem(rows[0]) : null
  }

  // Opt-in, and OFF unless the flag is exactly 'true' (finding F-25). Before this gate every fresh
  // deployment — a new production database included — came up holding `admin`/`demo` with the Admin
  // role, until somebody noticed. A strict string match
  // rather than a truthiness check: '1', 'yes' or 'TRUE' in a values file must not silently arm it.
  private seedingEnabled(): boolean {
    return process.env.SEED_DEMO_ACCOUNTS === 'true'
  }

  private async seedIfEmpty(): Promise<void> {
    if (!this.seedingEnabled()) {
      this.logger.log('Demo login accounts not seeded (SEED_DEMO_ACCOUNTS is not "true")')
      return
    }
    const { rows } = await this.pool.query<{ n: number }>(
      'select count(*)::int as n from auth_user',
    )
    if (Number(rows[0].n) > 0) {
      return
    }
    for (const a of demoAccounts) {
      await this.pool.query(
        `insert into auth_user (username, password, name, role, side) values ($1, $2, $3, $4, $5)
         on conflict (username) do nothing`,
        [a.username, await hashPassword(a.password), a.name, a.role, a.side],
      )
    }
    this.logger.log(`Seeded ${demoAccounts.length} demo login accounts`)
  }
}

// The principal a session resolves to. `email` only when set, so a demo account's identity has no
// `email` key at all.
function identityOfProfile(profile: AuthAccountProfile): Identity {
  return {
    username: profile.username,
    role: profile.role,
    side: profile.side,
    ...(profile.email ? { email: profile.email } : {}),
    // The only place a bearer becomes an Identity, so the only place the agent marker is set.
    ...(profile.role === AGENT_ROLE ? { via: 'agent' as const } : {}),
  }
}

// DB null -> absent key, so a demo account's profile has no `email` at all rather than `email: null`.
function toProfile(row: AuthUserRow): AuthAccountProfile {
  return {
    username: row.username,
    name: row.name,
    role: row.role,
    side: row.side,
    email: row.email ?? undefined,
  }
}

export interface MembershipAccount {
  username: string
  name: string
  role: string
  email: string | null
  authSource: string
}

export interface AccountListItem {
  username: string
  name: string
  role: string
  side: Side
  authSource: string
  groups: string[]
  lastLoginAt: string | null
}

interface AccountRow {
  username: string
  name: string
  role: string
  side: Side
  auth_source: string
  groups: string | null
  // The driver returns a JS `Date` for `timestamptz` (no custom parser installed); widened here so
  // the type reflects what actually arrives rather than what the DDL name suggests.
  last_login_at: string | Date | null
}

const ACCOUNT_COLUMNS = 'username, name, role, side, auth_source, groups, last_login_at'

// The one row mapping behind listAccounts and accountOf.
function toAccountListItem(r: AccountRow): AccountListItem {
  return {
    username: r.username,
    name: r.name,
    role: r.role,
    side: r.side,
    authSource: r.auth_source,
    groups: parseGroups(r.groups),
    lastLoginAt: toIso(r.last_login_at),
  }
}

// `groups` is stored as a JSON array text column. A row written before this column existed, or any
// malformed value, degrades to "no groups" rather than taking the account list down.
function parseGroups(raw: string | null): string[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((g): g is string => typeof g === 'string') : []
  } catch {
    return []
  }
}

// node-pg installs no custom `pg-types` parser for `timestamptz` (see database.module.ts), so
// against a real Postgres this arrives as a JS `Date`, not a string. Same posture as parseGroups:
// the account list is a diagnostic surface, so an unparseable or legacy value degrades to `null`
// rather than throwing and taking the whole listAccounts() call down.
function toIso(raw: string | Date | null): string | null {
  if (!raw) return null
  const d = new Date(raw)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}
