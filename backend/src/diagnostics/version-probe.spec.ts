import { versionCheck } from './version-probe'

describe('versionCheck', () => {
  it('is ok when one sha is a prefix of the other', () => {
    const full = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
    const c = versionCheck(full, 'a1b2c3d')
    expect(c).toMatchObject({ id: 'version', category: 'version', status: 'ok' })
    expect(versionCheck('A1B2C3D', full).status).toBe('ok')
  })

  it('warns when a side is not a commit sha', () => {
    const c = versionCheck('1.2.3', 'a1b2c3d')
    expect(c.status).toBe('warn')
    expect(c.reason).toContain('cannot compare')
  })

  it('warns when a side is missing', () => {
    expect(versionCheck(undefined, 'a1b2c3d').status).toBe('warn')
  })

  it('fails on different commits and names both', () => {
    const c = versionCheck('a1b2c3d4', 'ffffff1')
    expect(c.status).toBe('fail')
    expect(c.reason).toContain('a1b2c3d4')
    expect(c.reason).toContain('ffffff1')
  })

  it('warns on a sha shorter than 7 characters', () => {
    expect(versionCheck('abc', 'abc1234').status).toBe('warn')
  })
})
