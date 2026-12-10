import {
  BadRequestException,
  ConflictException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  Logger,
  NotFoundException,
  OnModuleInit,
  Put,
} from '@nestjs/common'
import { z } from 'zod'
import { AuthAccountStore, type AccountListItem } from '../core/governance/auth-account.store'
import { AuthService } from '../core/governance/auth.service'
import { ADMIN_ROLE } from '../core/governance/demo-accounts'
import { ANONYMOUS_ACTOR, GovernanceService } from '../core/governance/governance.service'
import { GroupRoleStore, type GroupRoleRow } from './group-role.store'
import { KNOWN_ROLES, roleForGroups } from './oidc/group-role'
import type { Identity } from '../core/governance/identity'
import { errorMessage } from '../core/util/error-message'
import { parseBody } from '../core/http/zod-validation.pipe'
import { Access } from '../core/governance/access.decorator'

// `@Body()` is raw JSON.parse output (no global ValidationPipe). Both fields stay optional so a
// missing one keeps its specific 400 below; a field of the wrong type is a 400 here instead of a
// TypeError (500) on `.trim()`. An absent body reads as an empty one.
const GroupRoleBodySchema = z
  .object({ groupPath: z.string().optional(), role: z.string().optional() })
  .optional()

// Longer than any real Keycloak group path; bounds what an Admin can store.
const GROUP_PATH_MAX = 255

// A mapping may point only at KNOWN_ROLES. `role` is a free-text column, but only those values mean
// anything to the app (and only ADMIN_ROLE actually gates), so an unknown value would be a silent
// no-op rather than a grant.
// Admin-only face over the login accounts. Deliberately asymmetric: accounts are READ-ONLY here —
// an SSO account's role comes from its Keycloak groups on every login, and a local account's from
// the seed, so a per-account role write would be a button that lies. The granting lever is the
// group -> role mapping below.
@Controller('auth')
export class AccountAdminController implements OnModuleInit {
  private readonly logger = new Logger(AccountAdminController.name)

  constructor(
    private readonly auth: AuthService,
    private readonly gov: GovernanceService,
    private readonly accountStore: AuthAccountStore,
    private readonly groupRoles: GroupRoleStore,
  ) {}

  onModuleInit(): void {
    this.gov.registerWrite('auth.group-role.upsert', 'auth.group-role.clear')
  }

  // The admin gate. For a WRITE (`write` given) a refusal is recorded before it is thrown, as
  // UsersController.adminForWrite does: REQ-0040 requires a rejected write to still produce a
  // `denied` audit row, an unauthenticated caller as ANONYMOUS_ACTOR and a non-Admin by name. Reads
  // stay unrecorded: the log records who changed the mapping, not who looked at it.
  private admin(authorization?: string, write?: { action: string; target: string }): Identity {
    let identity: Identity
    try {
      identity = this.auth.authenticate(AuthService.bearer(authorization))
    } catch (err) {
      if (write) this.gov.denyWrite({ actor: ANONYMOUS_ACTOR, ...write })
      throw err
    }
    if (identity.role !== ADMIN_ROLE) {
      if (write) this.gov.denyWrite({ actor: identity.username, ...write })
      throw new ForbiddenException('Admin role required')
    }
    return identity
  }

  @Get('accounts')
  async accounts(@Headers('authorization') authorization?: string): Promise<AccountListItem[]> {
    this.admin(authorization)
    return this.accountStore.listAccounts()
  }

  @Get('group-roles')
  async groupRolesList(@Headers('authorization') authorization?: string): Promise<GroupRoleRow[]> {
    this.admin(authorization)
    return this.groupRoles.list()
  }

  // Group paths are full Keycloak paths, matched exactly (no prefix inference) — a value with no
  // leading `/` would be stored but never match any real group, which is a confusing silent no-op
  // for an Admin configuring the mapping, so it is rejected up front instead.
  // The same goes for a trailing slash, embedded whitespace or an unbounded length: none can name a
  // real group.
  private requireGroupPath(raw: string | undefined): string {
    const groupPath = (raw ?? '').trim()
    if (!groupPath) throw new BadRequestException('groupPath is required')
    if (!groupPath.startsWith('/')) throw new BadRequestException('groupPath must start with /')
    if (groupPath.length > 1 && groupPath.endsWith('/')) {
      throw new BadRequestException('groupPath must not end with /')
    }
    if (/\s/.test(groupPath)) throw new BadRequestException('groupPath must not contain whitespace')
    if (groupPath.length > GROUP_PATH_MAX) {
      throw new BadRequestException(`groupPath must be at most ${GROUP_PATH_MAX} characters`)
    }
    return groupPath
  }

  // The group path travels in the BODY, not the URL: a Keycloak group path contains slashes
  // (`/workbench-demo/ai-workbench-admins`) and would be torn apart by a route parameter.
  @Access('service-checked', 'admin check with an audited denial (denyWrite) in the handler')
  @Put('group-roles')
  async groupRoleUpsert(
    @Body() body: unknown,
    @Headers('authorization') authorization?: string,
  ): Promise<GroupRoleRow & { rolesReapplied: boolean }> {
    const identity = this.admin(authorization, {
      action: 'auth.group-role.upsert',
      target: rawGroupPath(body),
    })
    const valid = parseBody(GroupRoleBodySchema, body)
    const groupPath = this.requireGroupPath(valid?.groupPath)
    const role = (valid?.role ?? '').trim()
    if (!KNOWN_ROLES.includes(role)) throw new BadRequestException(`Unknown role: ${role}`)

    const next = { ...(await this.groupRoles.mapping()), [groupPath]: role }
    await this.refuseIfNoAdminRemains(next, identity, 'auth.group-role.upsert', groupPath)
    const row = await this.gov.govern(
      { identity, action: 'auth.group-role.upsert', target: groupPath, write: true },
      () => this.groupRoles.upsert(groupPath, role, identity.username),
    )
    return { ...row, rolesReapplied: await this.reapplyMapping() }
  }

  // Not a DELETE: governance structurally refuses to allow-list delete/remove/destroy verbs, so
  // removing a mapping is expressed as a "clear" write (the same shape `projects` uses for archive).
  // Clearing a path that has no mapping is a 404, not `ok`: an Admin who mistyped the path would
  // otherwise believe access was revoked while nothing changed.
  @Access('service-checked', 'admin check with an audited denial (denyWrite) in the handler')
  @Put('group-roles/clear')
  async groupRoleClear(
    @Body() body: unknown,
    @Headers('authorization') authorization?: string,
  ): Promise<{ ok: true; rolesReapplied: boolean }> {
    const identity = this.admin(authorization, {
      action: 'auth.group-role.clear',
      target: rawGroupPath(body),
    })
    const groupPath = this.requireGroupPath(parseBody(GroupRoleBodySchema, body)?.groupPath)

    const next = { ...(await this.groupRoles.mapping()) }
    if (!Object.hasOwn(next, groupPath)) {
      throw new NotFoundException(`No mapping for group ${groupPath}`)
    }
    delete next[groupPath]
    await this.refuseIfNoAdminRemains(next, identity, 'auth.group-role.clear', groupPath)
    await this.gov.govern(
      { identity, action: 'auth.group-role.clear', target: groupPath, write: true },
      () => this.groupRoles.clear(groupPath),
    )
    return { ok: true, rolesReapplied: await this.reapplyMapping() }
  }

  // A mapping change applies to every SSO account at once (reapplyMapping), so one wrong click could
  // demote every Admin, the acting one included; in an SSO-only deployment the way back would be a
  // database edit. The change is judged as it would stand AFTERWARDS, over the stored SSO groups
  // plus the local Admins, and refused (409, audited as denied) when no Admin would remain.
  private async refuseIfNoAdminRemains(
    next: Record<string, string>,
    identity: Identity,
    action: string,
    target: string,
  ): Promise<void> {
    const admins = await this.accountStore.adminsUnder((groups) => roleForGroups(groups, next))
    if (admins > 0) return
    this.gov.denyWrite({ actor: identity.username, action, target })
    throw new ConflictException(
      'This change would leave no account with the Admin role, so it is refused. Map another ' +
        'group to Admin first.',
    )
  }

  // A mapping change applies to the existing SSO accounts at once, and through the per-request role
  // lookup to their open sessions too, instead of at each person's next login. Runs after the
  // mapping itself was written and audited: if this step fails, the mapping stands and the accounts
  // catch up at their next login, which the caller is told (`rolesReapplied: false`) instead of a 500
  // that would read as if nothing had changed.
  private async reapplyMapping(): Promise<boolean> {
    try {
      const mapping = await this.groupRoles.mapping()
      await this.accountStore.applyRoleMapping((groups) => roleForGroups(groups, mapping))
      return true
    } catch (err) {
      this.logger.warn(
        'group -> role mapping changed, but the roles of existing accounts could not be ' +
          `reapplied; they follow at their next login: ${errorMessage(err)}`,
      )
      return false
    }
  }
}

// The audit target of a refused write, read before the body is validated: the gate runs first, so a
// malformed body is still refused (and recorded) as unauthorised rather than as a 400.
function rawGroupPath(body: unknown): string {
  const groupPath = (body as { groupPath?: unknown } | null | undefined)?.groupPath
  return typeof groupPath === 'string' ? groupPath : ''
}
