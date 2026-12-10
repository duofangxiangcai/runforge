import { ForbiddenException } from '@nestjs/common'
import { AuditStore } from '../core/audit/audit.store'
import { GovernanceService } from '../core/governance/governance.service'
import type { Identity } from '../core/governance/identity'
import { InMemoryCredentialStore } from './credential-store'
import { InMemoryProfileStore } from './profile-store'
import { MockSshProxy } from './ssh-proxy.port'
import {
  HostKeyRefusedError,
  SessionLimitError,
  TerminalService,
  sessionLimitsFromEnv,
} from './terminal.service'

const WANG: Identity = { username: 'wang', role: 'CN Developer' }
const AGENT: Identity = { username: 'wang', role: 'CN Developer', via: 'agent' }
const NOW = '2026-06-08T00:00:00.000Z'

function make() {
  const audit = new AuditStore()
  const gov = new GovernanceService(audit)
  gov.registerWrite(
    'terminal.profile.create',
    'terminal.profile.update',
    'terminal.credential.store',
  )
  const credentials = new InMemoryCredentialStore()
  const profiles = new InMemoryProfileStore()
  const proxy = new MockSshProxy()
  const service = new TerminalService(profiles, credentials, gov, audit, proxy)
  return { audit, gov, credentials, profiles, proxy, service }
}

const trustedDraft = {
  label: 'Build',
  host: 'build01',
  port: 22,
  sshUser: 'ci',
  authMethod: 'key',
  authRef: 'ssh-build01',
  hostKeyPolicy: 'strict',
}

describe('TerminalService — profile CRUD', () => {
  it('creates an owner-scoped profile via a bounded governed write', async () => {
    const { service, audit } = make()
    const p = await service.createProfile(WANG, trustedDraft, NOW)
    expect(p.owner).toBe('wang')
    expect(p.id).toMatch(/^prof-/)
    expect(audit.list({ action: 'terminal.profile.create' })[0].outcome).toBe('ok')
  })

  it('a profile never carries a credential, even if one is posted', async () => {
    const { service } = make()
    await expect(
      service.createProfile(WANG, { ...trustedDraft, password: 'hunter2' }, NOW),
    ).rejects.toThrow(/credential must not be inlined/)
  })

  it("a user cannot see another owner's profiles", async () => {
    const { service } = make()
    await service.createProfile(WANG, trustedDraft, NOW)
    expect(await service.listProfiles({ username: 'becker', role: 'DE' })).toHaveLength(0)
    expect(await service.listProfiles(WANG)).toHaveLength(1)
  })
})

describe('TerminalService — credential custody', () => {
  it('stores a credential by authRef and returns only the (non-secret) authRef', async () => {
    const { service, credentials, audit } = make()
    const out = await service.storeCredential(
      WANG,
      'ssh-build01',
      { kind: 'key', value: 's3cr3t' },
      NOW,
    )
    expect(out).toEqual({ authRef: 'ssh-build01' })
    expect(JSON.stringify(out)).not.toContain('s3cr3t')
    expect((await credentials.resolve('ssh-build01', 'wang'))?.value).toBe('s3cr3t')
    expect(audit.list({ action: 'terminal.credential.store' })[0].outcome).toBe('ok')
  })

  it('refuses an agent-driven identity — credential custody is human-channel only', async () => {
    const { service } = make()
    await expect(
      service.storeCredential(AGENT, 'ssh-x', { kind: 'key', value: 'x' }, NOW),
    ).rejects.toThrow(ForbiddenException)
  })
})

describe('TerminalService — SSH session lifecycle', () => {
  async function withTrustedProfile() {
    const ctx = make()
    ctx.proxy.trust('build01')
    await ctx.credentials.provide('ssh-build01', 'wang', { kind: 'key', value: 'mock-key' }, NOW)
    const profile = await ctx.service.createProfile(WANG, trustedDraft, NOW)
    return { ...ctx, profile }
  }

  it('opens a session against a trusted host and audits ssh.connect ok (host never leaks a credential)', async () => {
    const { service, audit, profile } = await withTrustedProfile()
    const result = await service.openSession(WANG, profile.id)
    expect(result.sessionId).toMatch(/^sess-/)
    expect(service.activeCount()).toBe(1)
    const rec = audit.list({ action: 'ssh.connect' })[0]
    expect(rec.outcome).toBe('ok')
    expect(rec.target).toBe('build01:22')
    expect(JSON.stringify(rec)).not.toContain('mock-key')
  })

  it('refuses + audits a host-key mismatch (strict, host not on record)', async () => {
    const { service, audit, credentials } = make()
    await credentials.provide('ssh-build01', 'wang', { kind: 'key', value: 'k' }, NOW)
    const p = await service.createProfile(WANG, { ...trustedDraft, host: 'unknown-host' }, NOW)
    await expect(service.openSession(WANG, p.id)).rejects.toThrow(HostKeyRefusedError)
    const rec = audit.list({ action: 'ssh.connect' })[0]
    expect(rec.outcome).toBe('denied')
    expect(rec.detail?.sshOutcome).toBe('refused')
    expect(service.activeCount()).toBe(0)
  })

  it('refuses an agent-driven identity — real sessions are never ai-auto', async () => {
    const { service, profile } = await withTrustedProfile()
    await expect(service.openSession(AGENT, profile.id)).rejects.toThrow(
      /human-channel only|never ai-auto/,
    )
  })

  it('enforces the per-user concurrent-session limit', async () => {
    const ctx = make()
    ctx.proxy.trust('build01')
    await ctx.credentials.provide('ssh-build01', 'wang', { kind: 'key', value: 'k' }, NOW)
    // limit is 3 by default — open 3, the 4th is refused
    const ids: string[] = []
    for (let i = 0; i < 3; i++) {
      const p = await ctx.service.createProfile(WANG, { ...trustedDraft, label: `p${i}` }, NOW)
      ids.push((await ctx.service.openSession(WANG, p.id)).sessionId)
    }
    const extra = await ctx.service.createProfile(WANG, { ...trustedDraft, label: 'p3' }, NOW)
    await expect(ctx.service.openSession(WANG, extra.id)).rejects.toThrow(SessionLimitError)
  })

  it('takeChannel returns the live channel for the owner and undefined for a foreign owner', async () => {
    const { service, profile } = await withTrustedProfile()
    const { sessionId } = await service.openSession(WANG, profile.id)
    const ch = service.takeChannel(WANG, sessionId)
    expect(ch).toBeDefined()
    expect(typeof ch?.write).toBe('function')
    // foreign owner gets nothing (no existence leak)
    expect(service.takeChannel({ username: 'becker', role: 'DE' }, sessionId)).toBeUndefined()
  })

  it("closes only the owner's session and audits ssh.close", async () => {
    const { service, audit, profile } = await withTrustedProfile()
    const { sessionId } = await service.openSession(WANG, profile.id)
    await service.closeSession({ username: 'becker', role: 'DE' }, sessionId) // foreign → no-op
    expect(service.activeCount()).toBe(1)
    await service.closeSession(WANG, sessionId)
    expect(service.activeCount()).toBe(0)
    expect(audit.list({ action: 'ssh.close' })[0].outcome).toBe('ok')
  })

  // `AGENT` carries the SAME username as `WANG` — DESIGN-0014-A has the agent act under the user's
  // identity — so the owner check these two methods already make passes for it. Only the channel
  // check separates them, which is why the negative test is the one that matters here.
  it('refuses an agent-driven identity on takeChannel — it must not seize the human channel', async () => {
    const { service, profile } = await withTrustedProfile()
    const { sessionId } = await service.openSession(WANG, profile.id)

    expect(() => service.takeChannel(AGENT, sessionId)).toThrow(/human-channel only|never ai-auto/)
    expect(service.takeChannel(WANG, sessionId)).toBeDefined()
  })

  it('refuses an agent-driven identity on closeSession — it must not tear the session down', async () => {
    const { service, profile } = await withTrustedProfile()
    const { sessionId } = await service.openSession(WANG, profile.id)

    await expect(service.closeSession(AGENT, sessionId)).rejects.toThrow(
      /human-channel only|never ai-auto/,
    )
    expect(service.activeCount()).toBe(1)
  })

  it('refuses a profile whose authRef belongs to another owner', async () => {
    const ctx = make()
    ctx.proxy.trust('build01')
    await ctx.credentials.provide('ref-1', 'alice', { kind: 'key', value: 's3cret' }, NOW)
    const MALLORY: Identity = { username: 'mallory', role: 'CN Developer' }
    // Mallory binds her own profile to alice's authRef — nothing about creating the profile is
    // owner-checked (it is Mallory's own profile), only resolving the credential at connect time.
    const profile = await ctx.service.createProfile(
      MALLORY,
      { ...trustedDraft, authRef: 'ref-1' },
      NOW,
    )
    await expect(ctx.service.openSession(MALLORY, profile.id)).rejects.toThrow(
      /not.*owner|forbidden/i,
    )
    const rec = ctx.audit.list({ action: 'ssh.connect' })[0]
    expect(rec.outcome).toBe('denied')
    expect(rec.detail?.sshOutcome).toBe('refused')
    expect(JSON.stringify(rec)).not.toContain('s3cret')
  })

  it('audits a connect that fails for any reason, not only a host-key mismatch', async () => {
    const { service, audit, proxy, profile } = await withTrustedProfile()
    jest.spyOn(proxy, 'open').mockRejectedValueOnce(new Error('connection refused'))
    await expect(service.openSession(WANG, profile.id)).rejects.toThrow('connection refused')
    const rec = audit.list({ action: 'ssh.connect' })[0]
    expect(rec.outcome).toBe('denied')
    expect(rec.detail?.reason).toBe('connection refused')
  })

  it('counts opens still connecting against the limit, so concurrent opens cannot exceed it', async () => {
    const ctx = make()
    ctx.proxy.trust('build01')
    await ctx.credentials.provide('ssh-build01', 'wang', { kind: 'key', value: 'k' }, NOW)
    const profile = await ctx.service.createProfile(WANG, trustedDraft, NOW)
    // Default per-user limit is 3; five opens race past the check before any connect completes.
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => ctx.service.openSession(WANG, profile.id)),
    )
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3)
    expect(ctx.service.activeCount()).toBe(3)
    // A failed open releases its reservation.
    jest.spyOn(ctx.proxy, 'open').mockRejectedValueOnce(new Error('down'))
    const { sessionId } = (results[0] as PromiseFulfilledResult<{ sessionId: string }>).value
    await ctx.service.closeSession(WANG, sessionId)
    await expect(ctx.service.openSession(WANG, profile.id)).rejects.toThrow('down')
    await expect(ctx.service.openSession(WANG, profile.id)).resolves.toBeDefined()
  })

  it('frees the slot and audits the close even when the proxy fails to dispose', async () => {
    const { service, audit, proxy, profile } = await withTrustedProfile()
    const { sessionId } = await service.openSession(WANG, profile.id)
    jest.spyOn(proxy, 'close').mockRejectedValueOnce(new Error('dispose failed'))
    await expect(service.closeSession(WANG, sessionId)).rejects.toThrow('dispose failed')
    expect(service.activeCount()).toBe(0)
    expect(service.takeChannel(WANG, sessionId)).toBeUndefined()
    expect(audit.list({ action: 'ssh.close' })).toHaveLength(1)
  })
})

describe('sessionLimitsFromEnv', () => {
  it('reads both bounds from the environment', () => {
    expect(
      sessionLimitsFromEnv({
        TERMINAL_SESSION_PER_USER_LIMIT: '5',
        TERMINAL_SESSION_GLOBAL_CAP: '200',
      }),
    ).toEqual({ perUserLimit: 5, globalCap: 200 })
  })

  it.each(['', 'abc', '0', '-2', '2.5'])('keeps the default for %p', (value) => {
    expect(
      sessionLimitsFromEnv({
        TERMINAL_SESSION_PER_USER_LIMIT: value,
        TERMINAL_SESSION_GLOBAL_CAP: value,
      }),
    ).toEqual({ perUserLimit: 3, globalCap: 50 })
  })
})
