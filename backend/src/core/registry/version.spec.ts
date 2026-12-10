import { isContractCompatible, parseSemver, SUPPORTED_CONTRACT_MAJOR } from './version'

describe('contract versioning', () => {
  it('parses a well-formed semver', () => {
    expect(parseSemver('1.2.3')).toEqual({ major: 1, minor: 2, patch: 3 })
  })

  it('rejects a malformed version', () => {
    expect(parseSemver('1.2')).toBeNull()
    expect(parseSemver('v1.0.0')).toBeNull()
    expect(parseSemver('1.0.0-beta')).toBeNull()
  })

  it('accepts any minor/patch on the supported major', () => {
    expect(isContractCompatible(`${SUPPORTED_CONTRACT_MAJOR}.0.0`)).toBe(true)
    expect(isContractCompatible(`${SUPPORTED_CONTRACT_MAJOR}.7.4`)).toBe(true)
  })

  it('refuses a different major or a malformed version', () => {
    expect(isContractCompatible(`${SUPPORTED_CONTRACT_MAJOR + 1}.0.0`)).toBe(false)
    expect(isContractCompatible('0.9.0')).toBe(false)
    expect(isContractCompatible('not-semver')).toBe(false)
  })
})
