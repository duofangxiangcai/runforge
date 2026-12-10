import { Logger } from '@nestjs/common'
import { userRef } from '../core/logging/user-ref'
import type { AuthAccountStore, MembershipAccount } from '../core/governance/auth-account.store'
import type { UsersService } from '../users/users.service'
import { MemberProvisioning } from './member-provisioning'

// The behaviour around the database rather than in it (the pg spec beside this one covers that):
// a boot that must not fall over, and accounts that end up sharing one member row.

function account(username: string, extra: Partial<MembershipAccount> = {}): MembershipAccount {
  return {
    username,
    name: `Name of ${username}`,
    role: 'DE Developer',
    email: null,
    authSource: 'local',
    ...extra,
  }
}

function provisioning(
  accounts: MembershipAccount[],
  users: Partial<Record<'ensureTables' | 'ensureMember' | 'findAll', jest.Mock>> = {},
): MemberProvisioning {
  const store = {
    ready: jest.fn(async () => undefined),
    membershipAccounts: jest.fn(async () => accounts),
  }
  const directory = {
    ensureTables: jest.fn(async () => undefined),
    ensureMember: jest.fn(async () => true),
    findAll: jest.fn(async () => []),
    ...users,
  }
  return new MemberProvisioning(
    store as unknown as AuthAccountStore,
    directory as unknown as UsersService,
  )
}

describe('MemberProvisioning', () => {
  let warnings: string[]
  let errors: string[]

  beforeEach(() => {
    warnings = []
    errors = []
    jest.spyOn(Logger.prototype, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '))
    })
    jest.spyOn(Logger.prototype, 'error').mockImplementation((message: unknown) => {
      errors.push(String(message))
    })
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
  })

  afterEach(() => jest.restoreAllMocks())

  // A bootstrap hook that throws aborts the whole boot, and a backend that cannot boot restarts into
  // the same failure. A missing member row costs one person their inbox; a crash loop costs everyone
  // everything. So a failure here is logged and the boot goes on.
  it('lets the boot go on when writing a member row fails, and says so', async () => {
    const run = provisioning([account('mmg')], {
      ensureMember: jest.fn(async () => {
        throw new Error('connection reset')
      }),
    })

    await expect(run.onApplicationBootstrap()).resolves.toBeUndefined()
    expect(errors.some((e) => e.includes('connection reset'))).toBe(true)
  })

  it('lets the boot go on when the tables cannot be read at all', async () => {
    const run = provisioning([account('mmg')], {
      ensureTables: jest.fn(async () => {
        throw new Error('relation is locked')
      }),
    })

    await expect(run.onApplicationBootstrap()).resolves.toBeUndefined()
    expect(errors.some((e) => e.includes('relation is locked'))).toBe(true)
  })

  // Two login accounts whose member email is the same share one inbox, one set of project
  // memberships and every `user:` notification addressed to either. That is never what somebody
  // meant, and nothing else would ever say it happened.
  it('warns when more than one login account maps to the same member email', async () => {
    const run = provisioning(
      [
        account('kim', { email: 'Shared@Example.com' }),
        account('lee', { email: 'shared@example.com' }),
        account('mmg'),
      ],
      {
        findAll: jest.fn(async () => [
          { id: 1, name: 'Kim', email: 'shared@example.com', role: 'DE Developer' },
          { id: 2, name: 'M', email: 'mmg@de.example.com', role: 'DE Developer' },
        ]),
      },
    )

    await run.onApplicationBootstrap()

    const shared = warnings.filter((w) => w.includes(userRef('shared@example.com')))
    expect(shared).toHaveLength(1)
    expect(shared[0]).toContain(userRef('kim'))
    expect(shared[0]).toContain(userRef('lee'))
    expect(shared[0]).not.toContain('shared@example.com')
    expect(warnings.some((w) => w.includes(userRef('mmg@de.example.com')))).toBe(false)
  })
})
