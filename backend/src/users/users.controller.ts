import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  OnModuleInit,
  Param,
  ParseIntPipe,
  Post,
  Put,
} from '@nestjs/common'
import { z } from 'zod'
import { UsersService } from './users.service'
import { AuthService } from '../core/governance/auth.service'
import { ANONYMOUS_ACTOR, GovernanceService } from '../core/governance/governance.service'
import { ADMIN_ROLE } from '../core/governance/demo-accounts'
import type { Identity } from '../core/governance/identity'
import { parseBody } from '../core/http/zod-validation.pipe'
import type { User, UserInput } from './user.model'
import { Access } from '../core/governance/access.decorator'

// `UserInput` (`Omit<User, 'id'>`) declares name/email/role as required strings, but nothing
// downstream actually requires a `string` — `UsersService.create`/`update` bind them as pg query
// parameters, and `pg`'s own `prepareValue` (node_modules/pg/lib/utils.js) stringifies whatever it
// is handed (`.toString()` for a number/boolean, `JSON.stringify` for a plain object, a Postgres
// array literal for an array) and never throws for the wrong JS type. `{"role": 5}` is inserted as
// the text `"5"` today, successfully — a `z.string()` field would 400 it, a tightening this
// conversion isn't meant to make. The one thing that DOES crash before reaching `pg` is a MISSING
// field: `undefined`/`null` become SQL `NULL`, which the `not null` columns reject with a raw
// Postgres error `UsersService` does not catch. So the check here is presence, not type. Not
// `.min(1)` either: an empty string passes `not null` today, and rejecting it would be the same
// kind of tightening — see the design record's `## Alternatives considered` / scope note. `create`
// and `update` both take a full `UserInput`, so both run it.
const UserInputSchema = z.custom<UserInput>(
  (v) => {
    if (v === null || typeof v !== 'object') return false
    const o = v as Record<string, unknown>
    return (
      o.name !== undefined &&
      o.name !== null &&
      o.email !== undefined &&
      o.email !== null &&
      o.role !== undefined &&
      o.role !== null
    )
  },
  { message: 'name, email and role are required' },
)

// The governance action names, registered once in `onModuleInit` and named again by each handler.
// `govern({ write: true })` refuses a name that was never registered, so the two sides must not drift.
const CREATE = 'users.create'
const UPDATE = 'users.update'
const ARCHIVE = 'users.archive'

// The staff roster. Brought under the governance envelope by DESIGN-0040 — the same envelope
// `projects` already uses — after every route here was found reachable with no Authorization header
// and leaving no audit record at all (finding F-01).
//
// Read and write are deliberately asymmetric. The roster is the member picker behind ProjectsView,
// so ANY authenticated principal may list it; only an Admin may change it. Reads are authenticated
// but not audited, matching `auth/account-admin.controller.ts` — the audit log records who changed
// the roster, not who looked at it.
@Controller('users')
export class UsersController implements OnModuleInit {
  constructor(
    private readonly users: UsersService,
    private readonly auth: AuthService,
    private readonly gov: GovernanceService,
  ) {}

  onModuleInit(): void {
    // `users.archive`, not `users.delete`: the envelope structurally refuses destructive action
    // names (`GovernanceService.registerWrite`, against its `DESTRUCTIVE_VERBS` word list), so
    // retirement is expressed as a soft-cancel write.
    this.gov.registerWrite(CREATE, UPDATE, ARCHIVE)
  }

  // Any valid bearer. Missing or unknown token -> 401 with no detail that distinguishes the two.
  private authenticated(authorization?: string): Identity {
    return this.auth.authenticate(AuthService.bearer(authorization))
  }

  /**
   * The admin gate for a WRITE: a refusal is recorded before it is thrown. REQ-0040 requires a
   * rejected core-entity write to still produce a `denied` audit record, and refusing without
   * recording leaves no trace at all — a test asserting merely that no `ok` row appears is also
   * satisfied by a write that vanished.
   *
   * Both refusals are recorded, and they are different facts. An unauthenticated caller has no name
   * (ANONYMOUS_ACTOR); an authenticated non-Admin has one, and recording it is the point — somebody
   * with a valid token probing an admin endpoint is exactly what a compliance reviewer is looking
   * for, and it is invisible in a log that only keeps successes.
   *
   * Reads stay unrecorded, matching the note at the top of this class: the log records who changed
   * the roster, not who looked at it, and a denied READ is not a write anyone attempted.
   */
  private adminForWrite(action: string, target: string, authorization?: string): Identity {
    let identity: Identity
    try {
      identity = this.authenticated(authorization)
    } catch (err) {
      this.gov.denyWrite({ actor: ANONYMOUS_ACTOR, action, target })
      throw err
    }
    if (identity.role !== ADMIN_ROLE) {
      this.gov.denyWrite({ actor: identity.username, action, target })
      throw new ForbiddenException('Admin role required')
    }
    return identity
  }

  @Get()
  async findAll(@Headers('authorization') authorization?: string): Promise<User[]> {
    this.authenticated(authorization)
    return this.users.findAll()
  }

  @Access('service-checked', 'admin check with an audited denial (denyWrite) in the handler')
  @Post()
  async create(
    @Body() body: UserInput,
    @Headers('authorization') authorization?: string,
  ): Promise<User> {
    // `adminForWrite` (auth, then Admin check) runs first, same as every other write below — an
    // unauthenticated or non-Admin caller must get 401/403 regardless of whether the body is
    // well-formed, not a 400 that tells an unauthenticated prober its JSON didn't parse. `body?.email`
    // (not `valid.email`) for the target: it must not itself throw before `adminForWrite` gets to
    // run, so it stays a plain, non-validating read the way `body.email` always was — a malformed or
    // absent body just yields `undefined`, recorded as `''` in the denied-write audit row.
    const identity = this.adminForWrite(CREATE, body?.email ?? '', authorization)
    const valid = parseBody(UserInputSchema, body)
    return this.gov.govern(
      { identity, action: CREATE, target: body?.email ?? '', write: true },
      () => this.users.create(valid),
    )
  }

  @Access('service-checked', 'admin check with an audited denial (denyWrite) in the handler')
  @Put(':id')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: UserInput,
    @Headers('authorization') authorization?: string,
  ): Promise<User> {
    const identity = this.adminForWrite(UPDATE, String(id), authorization)
    const valid = parseBody(UserInputSchema, body)
    return this.gov.govern({ identity, action: UPDATE, target: String(id), write: true }, () =>
      this.users.update(id, valid),
    )
  }

  // Still DELETE on the wire — it is the verb that removes a member from the collection, and the
  // frontend already speaks it — but the effect is an archive, not a row deletion.
  @Access('service-checked', 'admin check with an audited denial (denyWrite) in the handler')
  @Delete(':id')
  @HttpCode(204)
  async remove(
    @Param('id', ParseIntPipe) id: number,
    @Headers('authorization') authorization?: string,
  ): Promise<void> {
    const identity = this.adminForWrite(ARCHIVE, String(id), authorization)
    await this.gov.govern({ identity, action: ARCHIVE, target: String(id), write: true }, () =>
      this.users.remove(id),
    )
  }
}
