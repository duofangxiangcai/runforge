import { shapeSshAudit } from './ssh-audit'

const profile = { host: 'build01.example.internal', port: 22, sshUser: 'ci' }

describe('shapeSshAudit', () => {
  it('shapes host:port as the target and the non-secret detail', () => {
    const { target, detail } = shapeSshAudit(profile, 'ok')
    expect(target).toBe('build01.example.internal:22')
    expect(detail).toMatchObject({
      sshOutcome: 'ok',
      host: 'build01.example.internal',
      port: 22,
      sshUser: 'ci',
    })
  })

  it('carries a refusal reason but never a credential', () => {
    const { detail } = shapeSshAudit(profile, 'refused', { reason: 'host key mismatch' })
    expect(detail.reason).toBe('host key mismatch')
    expect(JSON.stringify(detail)).not.toMatch(/password|secret|key-/i)
  })

  it('includes a best-effort command marker when given', () => {
    const { detail } = shapeSshAudit(profile, 'ok', { command: 'ls -la' })
    expect(detail.command).toBe('ls -la')
  })

  it('keeps an explicitly empty reason or command instead of dropping it', () => {
    const { detail } = shapeSshAudit(profile, 'ok', { reason: '', command: '' })
    expect(detail).toMatchObject({ reason: '', command: '' })
  })

  it('brackets an IPv6 literal so the port stays unambiguous', () => {
    expect(shapeSshAudit({ ...profile, host: '::1' }, 'ok').target).toBe('[::1]:22')
  })
})
