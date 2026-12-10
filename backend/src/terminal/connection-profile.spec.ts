import { ProfileValidationError, validateProfileInput } from './connection-profile'

const valid = {
  label: 'Build 01',
  host: 'build01.example.internal',
  port: 22,
  sshUser: 'ci',
  authMethod: 'key',
  authRef: 'ssh-build01',
  hostKeyPolicy: 'strict',
}

describe('validateProfileInput', () => {
  it('accepts and trims a well-formed authRef-only profile', () => {
    const out = validateProfileInput({ ...valid, label: '  Build 01  ' })
    expect(out.label).toBe('Build 01')
    expect(out.authRef).toBe('ssh-build01')
    expect(out.hostKeyPolicy).toBe('strict')
  })

  it.each(['password', 'Password', 'passphrase', 'privateKey', 'private_key', 'secret', 'key'])(
    'refuses an inlined credential field "%s" — secrets are bound by authRef only',
    (field) => {
      expect(() => validateProfileInput({ ...valid, [field]: 'hunter2' })).toThrow(
        ProfileValidationError,
      )
    },
  )

  it('requires the string fields', () => {
    expect(() => validateProfileInput({ ...valid, host: '' })).toThrow(/host/)
    expect(() => validateProfileInput({ ...valid, authRef: '   ' })).toThrow(/authRef/)
  })

  it('bounds the port to 1..65535 integers', () => {
    expect(() => validateProfileInput({ ...valid, port: 0 })).toThrow(/port/)
    expect(() => validateProfileInput({ ...valid, port: 70000 })).toThrow(/port/)
    expect(() => validateProfileInput({ ...valid, port: 22.5 })).toThrow(/port/)
  })

  it('enforces the authMethod and hostKeyPolicy enums', () => {
    expect(() => validateProfileInput({ ...valid, authMethod: 'totp' })).toThrow(/authMethod/)
    expect(() => validateProfileInput({ ...valid, hostKeyPolicy: 'none' })).toThrow(/hostKeyPolicy/)
  })

  it('refuses terminal control characters, which the session banner would echo into xterm', () => {
    expect(() => validateProfileInput({ ...valid, host: 'build01\u001b[2J' })).toThrow(/host/)
    expect(() => validateProfileInput({ ...valid, sshUser: 'ci\u009b31m' })).toThrow(/sshUser/)
    expect(() => validateProfileInput({ ...valid, label: 'Build\r\nfake' })).toThrow(/label/)
  })

  it('bounds field length and refuses whitespace inside host and sshUser', () => {
    expect(() => validateProfileInput({ ...valid, label: 'x'.repeat(256) })).toThrow(/at most/)
    expect(validateProfileInput({ ...valid, label: 'x'.repeat(255) }).label).toHaveLength(255)
    expect(() => validateProfileInput({ ...valid, host: 'build 01' })).toThrow(/whitespace/)
    expect(() => validateProfileInput({ ...valid, sshUser: 'c i' })).toThrow(/whitespace/)
    expect(validateProfileInput({ ...valid, label: 'Build 01' }).label).toBe('Build 01')
  })

  it('rejects a non-object body', () => {
    expect(() => validateProfileInput(null)).toThrow(ProfileValidationError)
    expect(() => validateProfileInput('nope')).toThrow(ProfileValidationError)
  })
})
