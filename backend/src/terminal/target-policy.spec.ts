import {
  assertTargetLiteralAllowed,
  resolveAllowedTarget,
  TargetRefusedError,
} from './target-policy'
import { validateProfileInput } from './connection-profile'

const none = {}
const env = (v: string) => ({ TERMINAL_ALLOWED_TARGETS: v })
const to = (ip: string) => async () => [ip]

describe('always-refused targets', () => {
  it.each([
    '127.0.0.1',
    '127.5.5.5',
    '::1',
    '::ffff:127.0.0.1',
    '169.254.169.254',
    'fe80::1',
    '0.0.0.0',
    '::',
  ])('refuses %s even with no allowlist and even when allowlisted', async (ip) => {
    expect(() => assertTargetLiteralAllowed(ip, 22, none)).toThrow(TargetRefusedError)
    await expect(resolveAllowedTarget(ip, 22, none)).rejects.toThrow(TargetRefusedError)
    await expect(resolveAllowedTarget(ip, 22, env('0.0.0.0/0,::/0'))).rejects.toThrow(
      TargetRefusedError,
    )
  })

  it('refuses localhost by name and a name that resolves to loopback or metadata', async () => {
    expect(() => assertTargetLiteralAllowed('localhost', 22, none)).toThrow(TargetRefusedError)
    await expect(resolveAllowedTarget('evil.example', 22, none, to('127.0.0.1'))).rejects.toThrow(
      TargetRefusedError,
    )
    await expect(
      resolveAllowedTarget('evil.example', 22, env('evil.example'), to('169.254.169.254')),
    ).rejects.toThrow(TargetRefusedError)
    // any bad address among several refuses the name
    await expect(
      resolveAllowedTarget('evil.example', 22, none, async () => ['10.0.0.5', '127.0.0.1']),
    ).rejects.toThrow(TargetRefusedError)
  })
})

describe('without TERMINAL_ALLOWED_TARGETS', () => {
  it('keeps other targets reachable and returns the resolved address', async () => {
    expect(() => assertTargetLiteralAllowed('build01', 22, none)).not.toThrow()
    await expect(resolveAllowedTarget('build01', 22, none, to('10.1.2.3'))).resolves.toBe(
      '10.1.2.3',
    )
  })
})

describe('with an allowlist', () => {
  const list = env(
    'build01.example.internal, 10.20.0.0/16, [fd00::/8]:22, jump.example.internal:2222',
  )

  it('admits a listed hostname, CIDR member and IPv6 CIDR', async () => {
    await expect(
      resolveAllowedTarget('build01.example.internal', 22, list, to('172.16.0.9')),
    ).resolves.toBe('172.16.0.9')
    await expect(resolveAllowedTarget('other', 22, list, to('10.20.3.4'))).resolves.toBe(
      '10.20.3.4',
    )
    await expect(resolveAllowedTarget('fd00::5', 22, list)).resolves.toBe('fd00::5')
  })

  it('refuses an unlisted name or address, and the wrong port', async () => {
    await expect(resolveAllowedTarget('other', 22, list, to('10.21.0.1'))).rejects.toThrow(
      TargetRefusedError,
    )
    await expect(resolveAllowedTarget('fd00::5', 2200, list)).rejects.toThrow(TargetRefusedError)
    await expect(
      resolveAllowedTarget('jump.example.internal', 22, list, to('10.1.1.1')),
    ).rejects.toThrow(TargetRefusedError)
    await expect(
      resolveAllowedTarget('jump.example.internal', 2222, list, to('10.1.1.1')),
    ).resolves.toBe('10.1.1.1')
  })

  it('judges the resolved address, so a name pointing outside the CIDR is refused', async () => {
    await expect(
      resolveAllowedTarget('somewhere.example', 22, env('10.20.0.0/16'), to('8.8.8.8')),
    ).rejects.toThrow(TargetRefusedError)
  })

  it('gives early feedback on the literal at profile validation', () => {
    expect(() => assertTargetLiteralAllowed('build01.example.internal', 22, list)).not.toThrow()
    expect(() => assertTargetLiteralAllowed('10.20.3.4', 22, list)).not.toThrow()
    expect(() => assertTargetLiteralAllowed('10.99.3.4', 22, list)).toThrow(TargetRefusedError)
    expect(() =>
      assertTargetLiteralAllowed('jump.example.internal', 22, env('jump.example.internal:2222')),
    ).toThrow(TargetRefusedError)
    // a hostname a CIDR entry might admit is judged at connect time
    expect(() => assertTargetLiteralAllowed('anything', 22, env('10.0.0.0/8'))).not.toThrow()
  })

  it('rejects a malformed entry loudly', () => {
    expect(() => assertTargetLiteralAllowed('a', 22, env('10.0.0.0/99'))).toThrow(/prefix/)
    expect(() => assertTargetLiteralAllowed('a', 22, env('host:99999'))).toThrow(/port/)
  })
})

describe('validateProfileInput', () => {
  const body = {
    label: 'l',
    host: '10.99.0.1',
    port: 22,
    sshUser: 'u',
    authMethod: 'key',
    authRef: 'r',
    hostKeyPolicy: 'strict',
  }
  it('maps a refused target to a validation error', () => {
    expect(() => validateProfileInput({ ...body, host: '127.0.0.1' }, {})).toThrow(/not allowed/)
    expect(() => validateProfileInput(body, env('10.20.0.0/16'))).toThrow(/not allowed/)
    expect(validateProfileInput(body, {}).host).toBe('10.99.0.1')
  })
})
