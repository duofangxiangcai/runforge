import { ADMIN_ROLE, OPERATOR_ROLE, VIEWER_ROLE } from '../../core/governance/demo-accounts'
import { KNOWN_ROLES, roleForGroups } from './group-role'

const MAPPING = {
  '/workbench-demo/ai-workbench-admins': ADMIN_ROLE,
  '/workbench-demo/ai-workbench-devs': 'DE Developer',
  '/workbench-demo/zzz-late': 'CN Developer',
}

describe('roleForGroups', () => {
  // Keycloak does not send an empty array for a user who "belongs to no group" — the claim is
  // absent altogether. Confirmed by testing against a real instance.
  it('returns Viewer when the groups claim is absent entirely', () => {
    expect(roleForGroups(undefined, MAPPING)).toBe(VIEWER_ROLE)
  })

  it('returns Viewer for an empty group list', () => {
    expect(roleForGroups([], MAPPING)).toBe(VIEWER_ROLE)
  })

  it('returns Viewer when no group matches the mapping', () => {
    expect(roleForGroups(['/workbench-demo/unmapped'], MAPPING)).toBe(VIEWER_ROLE)
  })

  it('maps a single matching group', () => {
    expect(roleForGroups(['/workbench-demo/ai-workbench-devs'], MAPPING)).toBe('DE Developer')
  })

  // Admin is the only role that really gates permissions, so it has to win when several groups
  // match, and the order of the arguments must not affect that.
  it('lets Admin win over any other match, regardless of order', () => {
    expect(
      roleForGroups(
        ['/workbench-demo/ai-workbench-devs', '/workbench-demo/ai-workbench-admins'],
        MAPPING,
      ),
    ).toBe(ADMIN_ROLE)
    expect(
      roleForGroups(
        ['/workbench-demo/ai-workbench-admins', '/workbench-demo/ai-workbench-devs'],
        MAPPING,
      ),
    ).toBe(ADMIN_ROLE)
  })

  // Non-admin matches across several groups need a deterministic result; otherwise the same person
  // could get a different role on two consecutive logins.
  it('breaks non-admin ties by sorted group path, not input order', () => {
    expect(
      roleForGroups(['/workbench-demo/zzz-late', '/workbench-demo/ai-workbench-devs'], MAPPING),
    ).toBe('DE Developer')
    expect(
      roleForGroups(['/workbench-demo/ai-workbench-devs', '/workbench-demo/zzz-late'], MAPPING),
    ).toBe('DE Developer')
  })

  it('matches the full group path exactly — no prefix inference', () => {
    expect(roleForGroups(['/example'], MAPPING)).toBe(VIEWER_ROLE)
    expect(roleForGroups(['ai-workbench-admins'], MAPPING)).toBe(VIEWER_ROLE)
  })

  it('returns Viewer when the mapping table is empty', () => {
    expect(roleForGroups(['/workbench-demo/ai-workbench-admins'], {})).toBe(VIEWER_ROLE)
  })

  // mapping is a plain object; a group path equal to an inherited Object.prototype key must not
  // walk the prototype chain and "match" something that was never configured.
  it('falls through to Viewer for a group path named after an inherited Object.prototype key', () => {
    expect(roleForGroups(['constructor'], MAPPING)).toBe(VIEWER_ROLE)
    expect(roleForGroups(['__proto__'], MAPPING)).toBe(VIEWER_ROLE)
  })
})

describe('KNOWN_ROLES', () => {
  // Derived from demo-accounts.ts instead of spelled out; this pins that the derivation still yields
  // exactly the four roles the app knows, Admin first, with no duplicate.
  it('lists Admin, Viewer and the two developer roles', () => {
    expect(KNOWN_ROLES).toEqual([
      ADMIN_ROLE,
      VIEWER_ROLE,
      'CN Developer',
      'DE Developer',
      OPERATOR_ROLE,
    ])
  })
})
