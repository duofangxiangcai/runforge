import { Logger } from '@nestjs/common'
import {
  accountEmailFor,
  describeAudience,
  memberEmailFor,
  resolveAudience,
} from './audience-resolution'

// REAL account shapes, deliberately. `users` rows carry `name` (the display name) and no username at
// all, and the three demo accounts are `wang`/'L. Wang', `becker`/'M. Becker', `admin`/'A. Ostmann'
// (core/governance/demo-accounts.ts), with `reconcileRealUsers` writing `${username}@de.example.com`. The
// previous fixture here used `{ name: 'Alice' }` with the principal `user:Alice`, so a resolver that
// compared the principal against the DISPLAY name passed every assertion while matching nobody in
// production. A fixture whose display name equals the principal value cannot tell the two apart.
const users = [
  { id: 1, name: 'L. Wang', email: 'wang@de.example.com', role: 'CN Developer' },
  { id: 2, name: 'M. Becker', email: 'becker@de.example.com', role: 'DE Developer' },
  { id: 3, name: 'A. Ostmann', email: 'admin@de.example.com', role: 'Admin' },
  // An SSO account: `oidc.controller.ts` makes the username the Keycloak email itself, so the
  // username already contains `@` and no domain may be appended to it.
  { id: 4, name: 'S. Oidc', email: 'sso.user@corp.example.com', role: 'CN Developer' },
]

describe('resolveAudience', () => {
  it('resolves everyone to every user', () => {
    expect(resolveAudience({ kind: 'everyone' }, users)).toEqual(['1', '2', '3', '4'])
  })

  it('resolves a role to the people who hold it', () => {
    expect(resolveAudience({ kind: 'role', role: 'CN Developer' }, users)).toEqual(['1', '4'])
  })

  it('resolves user:<username> against the account username, not the display name', () => {
    // The account is `username: 'wang'` with `name: 'L. Wang'`. `user:wang` is what
    // approval-timeout.service.ts and abandon-notice.ts publish; `user:L. Wang` is not a principal
    // anything produces, and must not be one this resolver accepts.
    expect(resolveAudience({ kind: 'principal', principal: 'user:wang' }, users)).toEqual(['1'])
    expect(resolveAudience({ kind: 'principal', principal: 'user:L. Wang' }, users)).toEqual([])
  })

  it('does not append a domain to a username that is already an address', () => {
    expect(
      resolveAudience({ kind: 'principal', principal: 'user:sso.user@corp.example.com' }, users),
    ).toEqual(['4'])
  })

  it('resolves role:<value> as a first-class scheme, to every holder', () => {
    // principal.ts: three of the four approver sources cannot produce a username, so an approval
    // assigned to a role arrives here as `role:<name>`. Before this was handled the notification
    // reached nobody.
    expect(resolveAudience({ kind: 'principal', principal: 'role:CN Developer' }, users)).toEqual([
      '1',
      '4',
    ])
    expect(resolveAudience({ kind: 'principal', principal: 'role:Auditor' }, users)).toEqual([])
  })

  it('resolves email:<address> case-insensitively against the verified email', () => {
    expect(
      resolveAudience({ kind: 'principal', principal: 'email:Becker@de.example.com' }, users),
    ).toEqual(['2'])
  })

  it('resolves a schemeless principal to NOBODY, never to a guessed user:', () => {
    // principal.ts forbids the guess: loose matching would let a row the principal migration missed
    // keep working, and nothing would report that the migration had not finished. `L. Wang` is a
    // real display name here on purpose — the old implementation matched it.
    expect(resolveAudience({ kind: 'principal', principal: 'L. Wang' }, users)).toEqual([])
    expect(resolveAudience({ kind: 'principal', principal: 'wang' }, users)).toEqual([])
  })

  it('resolves an unknown scheme to nobody', () => {
    expect(resolveAudience({ kind: 'principal', principal: 'group:everyone' }, users)).toEqual([])
    expect(resolveAudience({ kind: 'principal', principal: 'user:' }, users)).toEqual([])
  })

  it('does not widen an unmatched principal to everybody', () => {
    // A widening failure here would send one person's notification to the whole company.
    expect(resolveAudience({ kind: 'principal', principal: 'user:nobody' }, users)).toEqual([])
  })

  it('says so loudly when a principal addresses nobody for a reason a producer can fix', () => {
    // Zero recipients writes no delivery row and no inbox item, so without this line an unqualified
    // principal is indistinguishable from a notification that was simply never published.
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    try {
      resolveAudience({ kind: 'principal', principal: 'wang' }, users)
      resolveAudience({ kind: 'principal', principal: 'group:everyone' }, users)

      expect(warn).toHaveBeenCalledTimes(2)
      expect(warn.mock.calls[0][0]).toContain('"wang"')
      expect(warn.mock.calls[0][0]).toContain('no scheme')
      expect(warn.mock.calls[1][0]).toContain('"group:everyone"')
      expect(warn.mock.calls[1][0]).toContain('unknown scheme')
    } finally {
      warn.mockRestore()
    }
  })

  it('does not warn about a principal that resolved correctly', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    try {
      resolveAudience({ kind: 'principal', principal: 'user:wang' }, users)
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('resolves a role nobody holds to nobody', () => {
    expect(resolveAudience({ kind: 'role', role: 'Auditor' }, users)).toEqual([])
  })
})

describe('accountEmailFor', () => {
  it('mirrors inbox.controller.ts subscriberIdFor, including the already-an-address rule', () => {
    expect(accountEmailFor('wang')).toBe('wang@de.example.com')
    expect(accountEmailFor('Sso.User@corp.example.com')).toBe('sso.user@corp.example.com')
  })
})

// The inbox (who is calling) and the boot-time member provisioning (which rows must exist) both
// read this one rule; a stored account email wins, exactly as `identity.email` does in the inbox.
describe('memberEmailFor', () => {
  it('prefers a stored account email, lowercased', () => {
    expect(memberEmailFor({ username: 'kim', email: 'Kim.Lee@Example.com' })).toBe(
      'kim.lee@example.com',
    )
  })

  it('falls back to the username convention without one', () => {
    expect(memberEmailFor({ username: 'wang' })).toBe('wang@de.example.com')
    expect(memberEmailFor({ username: 'wang', email: null })).toBe('wang@de.example.com')
    expect(memberEmailFor({ username: 'Alice@Example.com', email: '' })).toBe('alice@example.com')
  })
})

describe('describeAudience', () => {
  it('names what was addressed, so an execution detail can quote it', () => {
    expect(describeAudience({ kind: 'everyone' })).toBe('everyone')
    expect(describeAudience({ kind: 'role', role: 'Admin' })).toBe('role:Admin')
    expect(describeAudience({ kind: 'principal', principal: 'user:wang' })).toBe('user:wang')
  })
})
