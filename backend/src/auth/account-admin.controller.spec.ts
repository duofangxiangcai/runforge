import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common'
import { AccountAdminController } from './account-admin.controller'

const ADMIN = { username: 'admin', role: 'Admin', side: 'DE' as const }
const VIEWER = { username: 'v@de.example.com', role: 'Viewer', side: 'DE' as const }

interface GovernedCall {
  action: string
  target?: string
  write?: boolean
}

function controller(identity: typeof ADMIN | typeof VIEWER = ADMIN) {
  const auth = { authenticate: jest.fn(() => identity) }
  // Mirrors GovernanceService.govern's real semantics rather than a pass-through: writes are only
  // let through once the action has been registered via registerWrite, exactly like the allow-list
  // check in the real service. This is what makes a missing onModuleInit() call, or a missing
  // `write: true`, actually fail a test instead of passing vacuously.
  const allowedWrites = new Set<string>()
  const governed: GovernedCall[] = []
  const gov = {
    denyWrite: jest.fn(),
    registerWrite: jest.fn((...actions: string[]) => {
      for (const action of actions) allowedWrites.add(action)
    }),
    govern: jest.fn(
      async (opts: { action: string; target?: string; write?: boolean }, fn: () => unknown) => {
        if (opts.write && !allowedWrites.has(opts.action)) {
          throw new ForbiddenException(`Write action not permitted: ${opts.action}`)
        }
        governed.push({ action: opts.action, target: opts.target, write: opts.write })
        return fn()
      },
    ),
  }
  const accounts = {
    applyRoleMapping: jest.fn(async () => 0),
    adminsUnder: jest.fn(async () => 1),
    listAccounts: jest.fn(async () => [
      {
        username: 'admin1@de.example.com',
        name: 'Anna Admin',
        role: 'Admin',
        side: 'DE',
        authSource: 'sso',
        groups: ['/workbench-demo/ai-workbench-admins'],
        lastLoginAt: '2026-08-12T00:00:00.000Z',
      },
    ]),
  }
  const groupRoles = {
    list: jest.fn(async () => [
      {
        groupPath: '/workbench-demo/ai-workbench-admins',
        role: 'Admin',
        updatedAt: '2026-08-12T00:00:00.000Z',
        updatedBy: 'admin',
      },
    ]),
    upsert: jest.fn(async (g: string, r: string, by: string) => ({
      groupPath: g,
      role: r,
      updatedAt: '2026-08-12T00:00:00.000Z',
      updatedBy: by,
    })),
    clear: jest.fn(async () => undefined),
    mapping: jest.fn(async (): Promise<Record<string, string>> => ({})),
  }
  const ctrl = new AccountAdminController(
    auth as never,
    gov as never,
    accounts as never,
    groupRoles as never,
  )
  return { ctrl, auth, gov, governed, accounts, groupRoles }
}

describe('AccountAdminController', () => {
  it('lists accounts for an Admin', async () => {
    const { ctrl } = controller()
    const rows = await ctrl.accounts('Bearer demo-admin')
    expect(rows).toHaveLength(1)
    expect(rows[0].groups).toEqual(['/workbench-demo/ai-workbench-admins'])
  })

  it('refuses the account list for a non-Admin', async () => {
    const { ctrl, accounts } = controller(VIEWER)
    await expect(ctrl.accounts('Bearer demo-v')).rejects.toBeInstanceOf(ForbiddenException)
    expect(accounts.listAccounts).not.toHaveBeenCalled()
  })

  it('refuses to read the mapping for a non-Admin', async () => {
    const { ctrl } = controller(VIEWER)
    await expect(ctrl.groupRolesList('Bearer demo-v')).rejects.toBeInstanceOf(ForbiddenException)
  })

  it('registers exactly the two group-role write actions on module init', () => {
    const { ctrl, gov } = controller()
    ctrl.onModuleInit()
    expect(gov.registerWrite).toHaveBeenCalledWith(
      'auth.group-role.upsert',
      'auth.group-role.clear',
    )
  })

  it('refuses a write when the actions were never registered (onModuleInit not called)', async () => {
    const { ctrl, groupRoles } = controller()
    // No ctrl.onModuleInit() here — the fake's allow-list is empty, exactly as it would be if the
    // controller never called registerWrite. Proves the registration is load-bearing, not decorative.
    await expect(
      ctrl.groupRoleUpsert({ groupPath: '/workbench-demo/g', role: 'Admin' }, 'Bearer demo-admin'),
    ).rejects.toBeInstanceOf(ForbiddenException)
    expect(groupRoles.upsert).not.toHaveBeenCalled()
  })

  it('upserts a mapping through the governance envelope', async () => {
    const { ctrl, governed, groupRoles } = controller()
    ctrl.onModuleInit()
    const row = await ctrl.groupRoleUpsert(
      { groupPath: '/workbench-demo/g', role: 'Admin' },
      'Bearer demo-admin',
    )
    expect(row.role).toBe('Admin')
    expect(groupRoles.upsert).toHaveBeenCalledWith('/workbench-demo/g', 'Admin', 'admin')
    expect(governed).toContainEqual({
      action: 'auth.group-role.upsert',
      target: '/workbench-demo/g',
      write: true,
    })
  })

  it('refuses a mapping write for a non-Admin', async () => {
    const { ctrl, groupRoles } = controller(VIEWER)
    await expect(
      ctrl.groupRoleUpsert({ groupPath: '/workbench-demo/g', role: 'Admin' }, 'Bearer demo-v'),
    ).rejects.toBeInstanceOf(ForbiddenException)
    expect(groupRoles.upsert).not.toHaveBeenCalled()
  })

  // REQ-0040: a refused write still leaves a `denied` row, named by the caller when there is one.
  it('records a refused mapping write by a non-Admin as denied', async () => {
    const { ctrl, gov } = controller(VIEWER)
    await expect(
      ctrl.groupRoleUpsert({ groupPath: '/workbench-demo/g', role: 'Admin' }, 'Bearer demo-v'),
    ).rejects.toBeInstanceOf(ForbiddenException)
    expect(gov.denyWrite).toHaveBeenCalledWith({
      actor: VIEWER.username,
      action: 'auth.group-role.upsert',
      target: '/workbench-demo/g',
    })
  })

  it('records a refused clear by an unauthenticated caller as an anonymous denial', async () => {
    const { ctrl, auth, gov, groupRoles } = controller()
    auth.authenticate.mockImplementation(() => {
      throw new UnauthorizedException()
    })
    await expect(
      ctrl.groupRoleClear({ groupPath: '/workbench-demo/g' }, undefined),
    ).rejects.toBeInstanceOf(UnauthorizedException)
    expect(gov.denyWrite).toHaveBeenCalledWith({
      actor: 'anonymous',
      action: 'auth.group-role.clear',
      target: '/workbench-demo/g',
    })
    expect(groupRoles.clear).not.toHaveBeenCalled()
  })

  it('does not record a refused read', async () => {
    const { ctrl, gov } = controller(VIEWER)
    await expect(ctrl.groupRolesList('Bearer demo-v')).rejects.toBeInstanceOf(ForbiddenException)
    expect(gov.denyWrite).not.toHaveBeenCalled()
  })

  it('rejects an empty group path', async () => {
    const { ctrl } = controller()
    await expect(
      ctrl.groupRoleUpsert({ groupPath: '  ', role: 'Admin' }, 'Bearer demo-admin'),
    ).rejects.toThrow('groupPath is required')
  })

  it('rejects a group path without a leading slash', async () => {
    const { ctrl } = controller()
    await expect(
      ctrl.groupRoleUpsert({ groupPath: 'workbench-demo/g', role: 'Admin' }, 'Bearer demo-admin'),
    ).rejects.toThrow('groupPath must start with /')
  })

  it('rejects a group path with a trailing slash', async () => {
    const { ctrl } = controller()
    await expect(
      ctrl.groupRoleUpsert({ groupPath: '/workbench-demo/g/', role: 'Admin' }, 'Bearer demo-admin'),
    ).rejects.toThrow('groupPath must not end with /')
  })

  it('rejects a group path with embedded whitespace', async () => {
    const { ctrl } = controller()
    await expect(
      ctrl.groupRoleUpsert(
        { groupPath: '/workbench-demo/ad mins', role: 'Admin' },
        'Bearer demo-admin',
      ),
    ).rejects.toThrow('groupPath must not contain whitespace')
  })

  it('rejects an over-long group path', async () => {
    const { ctrl } = controller()
    await expect(
      ctrl.groupRoleUpsert(
        { groupPath: '/' + 'g'.repeat(255), role: 'Admin' },
        'Bearer demo-admin',
      ),
    ).rejects.toThrow('groupPath must be at most 255 characters')
  })

  // A missing body or a field of the wrong type used to throw a TypeError on `.trim()`: a 500.
  it('answers 400, not 500, for a body field of the wrong type', async () => {
    const { ctrl } = controller()
    ctrl.onModuleInit()
    await expect(
      ctrl.groupRoleUpsert({ groupPath: 5, role: 'Admin' }, 'Bearer demo-admin'),
    ).rejects.toBeInstanceOf(BadRequestException)
    await expect(
      ctrl.groupRoleUpsert(
        { groupPath: '/workbench-demo/g', role: ['Admin'] },
        'Bearer demo-admin',
      ),
    ).rejects.toBeInstanceOf(BadRequestException)
    await expect(ctrl.groupRoleClear(null, 'Bearer demo-admin')).rejects.toBeInstanceOf(
      BadRequestException,
    )
  })

  it('answers 400 for a missing body', async () => {
    const { ctrl } = controller()
    await expect(ctrl.groupRoleUpsert(undefined, 'Bearer demo-admin')).rejects.toThrow(
      'groupPath is required',
    )
  })

  it('answers 404 for clearing a path that has no mapping, and writes nothing', async () => {
    const { ctrl, groupRoles } = controller()
    ctrl.onModuleInit()
    groupRoles.mapping.mockResolvedValue({ '/workbench-demo/other': 'Admin' })
    await expect(
      ctrl.groupRoleClear({ groupPath: '/workbench-demo/typo' }, 'Bearer demo-admin'),
    ).rejects.toBeInstanceOf(NotFoundException)
    expect(groupRoles.clear).not.toHaveBeenCalled()
  })

  it('rejects a role outside the known set', async () => {
    const { ctrl } = controller()
    await expect(
      ctrl.groupRoleUpsert(
        { groupPath: '/workbench-demo/g', role: 'Superuser' },
        'Bearer demo-admin',
      ),
    ).rejects.toThrow('Unknown role')
  })

  it('clears a mapping through the governance envelope', async () => {
    const { ctrl, governed, groupRoles } = controller()
    ctrl.onModuleInit()
    groupRoles.mapping.mockResolvedValue({ '/workbench-demo/g': 'Viewer' })
    await ctrl.groupRoleClear({ groupPath: '/workbench-demo/g' }, 'Bearer demo-admin')
    expect(groupRoles.clear).toHaveBeenCalledWith('/workbench-demo/g')
    expect(governed).toContainEqual({
      action: 'auth.group-role.clear',
      target: '/workbench-demo/g',
      write: true,
    })
  })

  it('refuses to clear when the actions were never registered (onModuleInit not called)', async () => {
    const { ctrl, groupRoles } = controller()
    groupRoles.mapping.mockResolvedValue({ '/workbench-demo/g': 'Viewer' })
    await expect(
      ctrl.groupRoleClear({ groupPath: '/workbench-demo/g' }, 'Bearer demo-admin'),
    ).rejects.toBeInstanceOf(ForbiddenException)
    expect(groupRoles.clear).not.toHaveBeenCalled()
  })
})

// A mapping change is applied to the accounts it concerns at once, not at their next login.
describe('AccountAdminController: a mapping change reaches existing accounts', () => {
  it('reapplies the mapping after an upsert', async () => {
    const { ctrl, accounts, groupRoles } = controller()
    ctrl.onModuleInit()
    groupRoles.list.mockResolvedValue([])
    await ctrl.groupRoleUpsert({ groupPath: '/workbench-demo/g', role: 'Admin' }, 'Bearer x')
    expect(accounts.applyRoleMapping).toHaveBeenCalledTimes(1)
  })

  it('reapplies the mapping after a clear', async () => {
    const { ctrl, accounts, groupRoles } = controller()
    ctrl.onModuleInit()
    groupRoles.mapping.mockResolvedValue({ '/workbench-demo/g': 'Viewer' })
    await ctrl.groupRoleClear({ groupPath: '/workbench-demo/g' }, 'Bearer x')
    expect(accounts.applyRoleMapping).toHaveBeenCalledTimes(1)
  })

  it('computes each role from the mapping as it stands after the change', async () => {
    const { ctrl, accounts, groupRoles } = controller()
    ctrl.onModuleInit()
    groupRoles.mapping.mockResolvedValue({ '/workbench-demo/g': 'Admin' })
    await ctrl.groupRoleUpsert({ groupPath: '/workbench-demo/g', role: 'Admin' }, 'Bearer x')
    const roleOf = (accounts.applyRoleMapping.mock.calls[0] as unknown[])[0] as (
      g: string[],
    ) => string
    expect(roleOf(['/workbench-demo/g'])).toBe('Admin')
    expect(roleOf(['/other'])).toBe('Viewer')
  })
})

// One wrong click must not lock every Admin out: in an SSO-only deployment the way back would be a
// database edit. A change that leaves no Admin (SSO accounts by their stored groups, plus local
// Admins) is refused before anything is written, and the refusal is audited.
describe('AccountAdminController: the last Admin is kept', () => {
  it('refuses an upsert that would leave no Admin, with 409 and no write', async () => {
    const { ctrl, accounts, groupRoles, gov } = controller()
    ctrl.onModuleInit()
    accounts.adminsUnder.mockResolvedValue(0)
    await expect(
      ctrl.groupRoleUpsert({ groupPath: '/workbench-demo/admins', role: 'Viewer' }, 'Bearer x'),
    ).rejects.toBeInstanceOf(ConflictException)
    expect(groupRoles.upsert).not.toHaveBeenCalled()
    expect(accounts.applyRoleMapping).not.toHaveBeenCalled()
    expect(gov.denyWrite).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'auth.group-role.upsert',
        target: '/workbench-demo/admins',
      }),
    )
  })

  it('refuses a clear that would leave no Admin', async () => {
    const { ctrl, accounts, groupRoles } = controller()
    ctrl.onModuleInit()
    groupRoles.mapping.mockResolvedValue({ '/workbench-demo/admins': 'Admin' })
    accounts.adminsUnder.mockResolvedValue(0)
    await expect(
      ctrl.groupRoleClear({ groupPath: '/workbench-demo/admins' }, 'Bearer x'),
    ).rejects.toBeInstanceOf(ConflictException)
    expect(groupRoles.clear).not.toHaveBeenCalled()
  })

  it('judges the mapping as it would be AFTER the change', async () => {
    const { ctrl, accounts, groupRoles } = controller()
    ctrl.onModuleInit()
    groupRoles.mapping.mockResolvedValue({
      '/workbench-demo/admins': 'Admin',
      '/workbench-demo/devs': 'DE Developer',
    })
    await ctrl.groupRoleUpsert({ groupPath: '/workbench-demo/admins', role: 'Viewer' }, 'Bearer x')
    const upsertView = (accounts.adminsUnder.mock.calls[0] as unknown[])[0] as (
      g: string[],
    ) => string
    expect(upsertView(['/workbench-demo/admins'])).toBe('Viewer')
    await ctrl.groupRoleClear({ groupPath: '/workbench-demo/devs' }, 'Bearer x')
    const clearView = (accounts.adminsUnder.mock.calls[1] as unknown[])[0] as (
      g: string[],
    ) => string
    expect(clearView(['/workbench-demo/devs'])).toBe('Viewer')
    expect(clearView(['/workbench-demo/admins'])).toBe('Admin')
  })

  // The mapping is written and audited before the roles are re-derived. If that second step fails,
  // the caller learns the mapping stands and the accounts will catch up at their next login, rather
  // than a 500 that reads as if nothing changed.
  it('reports a mapping that stands but whose roles could not be reapplied', async () => {
    const { ctrl, accounts, groupRoles } = controller()
    ctrl.onModuleInit()
    accounts.applyRoleMapping.mockRejectedValue(new Error('database down'))
    const res = await ctrl.groupRoleUpsert(
      { groupPath: '/workbench-demo/g', role: 'Admin' },
      'Bearer x',
    )
    expect(groupRoles.upsert).toHaveBeenCalled()
    expect(res).toMatchObject({ groupPath: '/workbench-demo/g', rolesReapplied: false })
    groupRoles.mapping.mockResolvedValue({ '/workbench-demo/g': 'Admin' })
    const cleared = await ctrl.groupRoleClear({ groupPath: '/workbench-demo/g' }, 'Bearer x')
    expect(cleared).toEqual({ ok: true, rolesReapplied: false })
  })
})
