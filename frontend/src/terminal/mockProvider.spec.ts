import { describe, expect, it } from 'vitest'
import { HostKeyMismatchError, SessionLimitError } from './contract'
import { MockTerminalService } from './mockProvider'
import { fallbackT } from './translate'

describe('MockTerminalService', () => {
  it('seeds a trusted server + a refusal host', async () => {
    const svc = new MockTerminalService(fallbackT)
    const profiles = await svc.listProfiles()
    expect(profiles).toHaveLength(2)
    expect(profiles.some((p) => p.host === 'build01.example.com')).toBe(true)
  })

  it('opens a working Mock FS session (no profile needed)', async () => {
    const svc = new MockTerminalService(fallbackT)
    const session = await svc.openSession('mock')
    if (session.kind !== 'line') throw new Error('expected line session')
    expect(session.write('whoami')).toBe('wang')
    expect(session.write('exit')).toBe('logout')
    expect(session.closed).toBe(true)
  })

  it('connects a trusted profile and runs a least-privilege shell', async () => {
    const svc = new MockTerminalService(fallbackT)
    const build = (await svc.listProfiles()).find((p) => p.host === 'build01.example.com')!
    const session = await svc.openSession(build.id)
    if (session.kind !== 'line') throw new Error('expected line session')
    expect(session.banner).toBe(
      fallbackT('terminal.mock.bannerSsh', {
        user: 'ci',
        host: 'build01.example.com',
      }),
    )
    expect(session.write('whoami')).toBe('ci')
  })

  it('refuses the strict host with no key on record (host-key mismatch)', async () => {
    const svc = new MockTerminalService(fallbackT)
    const staging = (await svc.listProfiles()).find((p) => p.host === 'staging.example.com')!
    await expect(svc.openSession(staging.id)).rejects.toBeInstanceOf(HostKeyMismatchError)
  })

  it('stores a credential and returns only the authRef (never the secret)', async () => {
    const svc = new MockTerminalService(fallbackT)
    const out = await svc.storeCredential({ authRef: 'ssh-new', value: 's3cr3t' })
    expect(out).toEqual({ authRef: 'ssh-new' })
    expect(JSON.stringify(out)).not.toContain('s3cr3t')
  })

  it('keeps the generated id even when the draft carries one', async () => {
    const svc = new MockTerminalService(fallbackT)
    const draft = {
      label: 'X',
      host: 'x.internal',
      port: 22,
      sshUser: 'u',
      authMethod: 'key' as const,
      authRef: 'ssh-build01',
      hostKeyPolicy: 'tofu' as const,
      id: 'prof-1',
    }
    const created = await svc.createProfile(draft)
    expect(created.id).not.toBe('prof-1')
    const updated = await svc.updateProfile(created.id, draft)
    expect(updated.id).toBe(created.id)
  })

  it('deleting an unknown profile rejects, like updating one', async () => {
    const svc = new MockTerminalService(fallbackT)
    await expect(svc.deleteProfile('prof-404')).rejects.toThrow(
      fallbackT('terminal.mock.profileNotFound', { id: 'prof-404' }),
    )
  })

  it('refuses to open a profile whose authRef was never provisioned', async () => {
    const svc = new MockTerminalService(fallbackT)
    const p = await svc.createProfile({
      label: 'Unbound',
      host: 'build01.example.com',
      port: 22,
      sshUser: 'ci',
      authMethod: 'key',
      authRef: 'ssh-never-stored',
      hostKeyPolicy: 'strict',
    })
    await expect(svc.openSession(p.id)).rejects.toThrow(
      fallbackT('terminal.mock.credentialMissing', { authRef: 'ssh-never-stored' }),
    )
    await svc.storeCredential({ authRef: 'ssh-never-stored', value: 'v', kind: 'key' })
    await expect(svc.openSession(p.id)).resolves.toBeDefined()
  })

  it('enforces the per-user concurrent-session limit', async () => {
    const svc = new MockTerminalService(fallbackT)
    await svc.openSession('mock')
    await svc.openSession('mock')
    await svc.openSession('mock')
    await expect(svc.openSession('mock')).rejects.toBeInstanceOf(SessionLimitError)
  })

  it('closing a session frees a slot', async () => {
    const svc = new MockTerminalService(fallbackT)
    const a = await svc.openSession('mock')
    await svc.openSession('mock')
    await svc.openSession('mock')
    a.close()
    await expect(svc.openSession('mock')).resolves.toBeDefined()
  })

  it('releases the session slot when the session self-closes via write (mock fs "exit")', async () => {
    const svc = new MockTerminalService(fallbackT)
    const a = await svc.openSession('mock')
    await svc.openSession('mock')
    await svc.openSession('mock')
    if (a.kind !== 'line') throw new Error('expected line session')
    a.write('exit')
    await expect(svc.openSession('mock')).resolves.toBeDefined()
  })

  it('releases the session slot when a simulated SSH session self-closes via write ("exit")', async () => {
    const svc = new MockTerminalService(fallbackT)
    const build = (await svc.listProfiles()).find((p) => p.host === 'build01.example.com')!
    const a = await svc.openSession(build.id)
    await svc.openSession('mock')
    await svc.openSession('mock')
    if (a.kind !== 'line') throw new Error('expected line session')
    a.write('exit')
    await expect(svc.openSession('mock')).resolves.toBeDefined()
  })
})
