import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common'
import { AuditStore } from '../../audit/audit.store'
import { AuthService } from '../../governance/auth.service'
import { RegistryService } from '../../registry/registry.service'
import { startMockUpstream, type MockUpstream } from '../../testing/mock-upstream'
import { gatewayHarness, provider, settled } from '../__fixtures__/gateway-harness'
import { AiProviderService } from '../ai-provider.service'
import { AiProviderTester } from '../ai-provider.tester'
import type { GatewayService } from '../gateway.service'
import { mintToken } from '../tokens'
import { TOKEN_SECRET } from '../__fixtures__/gateway-harness'
import { AiProviderController } from './ai-provider.controller'
import { GatewayAdminController } from './gateway-admin.controller'

// The page API of the gateway (Task 2.13). Every write is policy-declared and audited with the user
// and a diff (I-18); no response carries a credential (K13); a gateway token is no session (I-10).
const SENTINEL = 'SENTINEL-9b2d41e7-page-key'
const SESSION = 'Bearer tok-alice'

describe('gateway page API', () => {
  let mock: MockUpstream
  let mock2: MockUpstream
  let h: ReturnType<typeof gatewayHarness>
  let gateway: GatewayService
  let audit: AuditStore
  let auth: AuthService
  let service: AiProviderService
  let admin: GatewayAdminController
  let providers: AiProviderController

  beforeEach(async () => {
    mock = await startMockUpstream({ key: SENTINEL })
    mock2 = await startMockUpstream({ key: SENTINEL })
    h = gatewayHarness()
    await h.addProvider(provider('up1', mock.url), SENTINEL)
    gateway = await h.start()
    audit = new AuditStore()
    auth = new AuthService()
    auth.register('tok-alice', { username: 'alice', role: 'CN Developer', side: 'CN' })
    service = new AiProviderService(
      h.repo,
      h.secrets,
      new RegistryService(),
      audit,
      () => '2026-10-28T00:00:00.000Z',
    )
    admin = new GatewayAdminController(auth, audit, service, gateway)
    providers = new AiProviderController(
      service,
      new AiProviderTester(service, h.secrets),
      auth,
      gateway,
    )
  })

  afterEach(async () => {
    await h.stopAll()
    await mock.close()
    await mock2.close()
  })

  const audited = (action: string) => audit.list({ action })

  describe('routes', () => {
    it('lists the default, the groups and every purpose with its state', async () => {
      const rows = await admin.routes(SESSION)
      expect(rows[0]).toMatchObject({ id: '*', kind: 'default', state: 'not configured' })
      expect(rows.map((r) => r.id)).toEqual(
        expect.arrayContaining(['group:backend-text', 'group:review-lanes', 'kb-answer']),
      )
      expect(rows.find((r) => r.id === 'provider-test')).toBeUndefined()
      expect(rows.find((r) => r.id === 'eval-judge')).toMatchObject({
        readOnly: true,
        state: 'routed by environment',
      })
    })

    it('PUT routes/:purpose is audited, read back, and serves the next call (R-31, I-18)', async () => {
      await admin.putRoute('kb-answer', { providerId: 'up1', modelId: 'm1' }, SESSION)
      const [row] = audited('ai-provider.route')
      expect(row).toMatchObject({ actor: 'alice', target: 'kb-answer', outcome: 'ok' })
      expect(row.detail).toEqual({ before: null, after: { providerId: 'up1', modelId: 'm1' } })
      const listed = (await admin.routes(SESSION)).find((r) => r.id === 'kb-answer')
      expect(listed).toMatchObject({ state: 'ok', route: { providerId: 'up1', modelId: 'm1' } })
      await gateway.text({ purpose: 'kb-answer' }, { system: 's', userText: 'u' })
      expect(mock.requests.filter((r) => r.method === 'POST')).toHaveLength(1)
    })

    it('shows an inherited route and the refusal a purpose would get', async () => {
      await admin.putRoute('*', { providerId: 'up1', modelId: 'm1' }, SESSION)
      const rows = await admin.routes(SESSION)
      expect(rows.find((r) => r.id === 'kb-answer')).toMatchObject({ inheritedFrom: '*' })
      // A tool purpose on a provider without tools: inherits the default, refused as wire-mismatch.
      await h.addProvider(provider('up1', mock.url, { toolsSupported: false }), SENTINEL)
      await gateway.reload()
      const agentic = (await admin.routes(SESSION)).find((r) => r.id === 'kb-agentic')
      expect(agentic?.state).toMatch(/^refused: /)
    })

    it('unknown purpose -> 404; env-routed purpose -> 409 with the reason', async () => {
      await expect(
        admin.putRoute('no-such-purpose', { providerId: 'up1', modelId: 'm1' }, SESSION),
      ).rejects.toBeInstanceOf(NotFoundException)
      const env = admin.putRoute('eval-judge', { providerId: 'up1', modelId: 'm1' }, SESSION)
      await expect(env).rejects.toBeInstanceOf(ConflictException)
      await expect(
        admin.putRoute('eval-judge', { providerId: 'up1', modelId: 'm1' }, SESSION),
      ).rejects.toThrow(/routed by environment/)
      await expect(admin.clearRoute('eval-judge', SESSION)).rejects.toBeInstanceOf(
        ConflictException,
      )
    })

    it('a malformed body is a 400, and a refused write keeps the gateway status', async () => {
      await expect(
        admin.putRoute('kb-answer', { providerId: 'up1' }, SESSION),
      ).rejects.toBeInstanceOf(BadRequestException)
      await expect(
        admin.putRoute('kb-answer', { providerId: 'nope', modelId: 'm1' }, SESSION),
      ).rejects.toMatchObject({ status: 400 })
      expect(audited('ai-provider.route')).toHaveLength(0)
    })

    it('undo, clear and a group switch are each audited with their diff', async () => {
      await h.addProvider(provider('up2', mock2.url), SENTINEL)
      await gateway.reload()
      await admin.putRoute('kb-answer', { providerId: 'up1', modelId: 'm1' }, SESSION)
      await admin.putRoute('kb-answer', { providerId: 'up2', modelId: 'm1' }, SESSION)
      await admin.undoRoute('kb-answer', SESSION)
      expect(audited('ai-provider.route-undo')[0]).toMatchObject({
        actor: 'alice',
        detail: {
          before: { providerId: 'up2', modelId: 'm1' },
          after: { providerId: 'up1', modelId: 'm1' },
        },
      })
      await admin.clearRoute('kb-answer', SESSION)
      expect(audited('ai-provider.route-clear')[0]).toMatchObject({
        actor: 'alice',
        detail: { before: { providerId: 'up1', modelId: 'm1' }, after: null },
      })
      const out = await admin.putGroup(
        'backend-text',
        { providerId: 'up2', modelId: 'm1' },
        SESSION,
      )
      expect(out.kept).toEqual(expect.any(Array))
      expect(audited('ai-provider.route-group')[0]).toMatchObject({
        actor: 'alice',
        target: 'group:backend-text',
        detail: { before: null, after: { providerId: 'up2', modelId: 'm1' } },
      })
      await expect(
        admin.putGroup('no-group', { providerId: 'up2', modelId: 'm1' }, SESSION),
      ).rejects.toBeInstanceOf(NotFoundException)
    })

    // A group or default row has no wire of its own, so it is only as good as the members it
    // serves: "ok" over refused members hid every reason the page exists to show.
    it('a group row shows its refused members: partial, then refused, with each reason', async () => {
      await h.addProvider(provider('up1', mock.url, { toolsSupported: false }), SENTINEL)
      await gateway.reload()
      await admin.putGroup('backend-text', { providerId: 'up1', modelId: 'm1' }, SESSION)
      const group = async () =>
        (await admin.routes(SESSION)).find((r) => r.id === 'group:backend-text')
      const partial = await group()
      expect(partial?.state).toBe('partial')
      expect(partial?.detail?.split('\n')).toEqual([
        'kb-agentic needs tools; up1 has none',
        'kb-code-search needs tools; up1 has none',
      ])

      await h.addProvider(provider('up1', mock.url, { status: 'disabled' }), SENTINEL)
      await gateway.reload()
      const refused = await group()
      expect(refused?.state).toBe('refused: provider-disabled')
      // One line per distinct reason, naming the members it refuses.
      expect(refused?.detail).toMatch(
        /^provider up1 is missing or disabled \(oom-diagnosis, ci-verdict, agent-executor, /,
      )
      expect(refused?.detail).not.toContain('\n')
    })

    it('the default row aggregates the members it serves the same way', async () => {
      await h.addProvider(provider('up1', mock.url, { toolsSupported: false }), SENTINEL)
      await gateway.reload()
      await admin.putRoute('*', { providerId: 'up1', modelId: 'm1' }, SESSION)
      const rows = await admin.routes(SESSION)
      const def = rows.find((r) => r.id === '*')
      expect(def?.state).toBe('partial')
      expect(def?.detail).toContain('kb-agentic needs tools; up1 has none')
      // The group row inherits '*' and serves its members through it: the same verdict.
      expect(rows.find((r) => r.id === 'group:backend-text')?.state).toBe('partial')
    })
  })

  describe('settings, blocks, lock and prices', () => {
    it('PUT settings switches verification mode, audited', async () => {
      await admin.settings({ verificationMode: false }, SESSION)
      expect(audited('ai-provider.settings')[0]).toMatchObject({
        actor: 'alice',
        detail: { verificationMode: { before: true, after: false } },
      })
      await expect(admin.settings({ verificationMode: 'off' }, SESSION)).rejects.toBeInstanceOf(
        BadRequestException,
      )
    })

    it('clear-block clears the block, audited, and the next call is served (I-17)', async () => {
      await admin.putRoute('kb-answer', { providerId: 'up1', modelId: 'm1' }, SESSION)
      await h.repo.setBlocked('up1', { reason: 'upstream-exhausted', at: '2026-10-28T01:00:00Z' })
      await gateway.reload()
      await expect(
        gateway.text({ purpose: 'kb-answer' }, { system: 's', userText: 'u' }),
      ).rejects.toThrow()
      await admin.clearBlock('up1', SESSION)
      expect(audited('ai-provider.clear-block')[0]).toMatchObject({
        actor: 'alice',
        target: 'up1',
        detail: { before: { reason: 'upstream-exhausted' }, after: null },
      })
      await gateway.text({ purpose: 'kb-answer' }, { system: 's', userText: 'u' })
      await expect(admin.clearBlock('nope', SESSION)).rejects.toBeInstanceOf(NotFoundException)
    })

    it('a free probe that succeeds clears a block, audited as a re-check', async () => {
      await h.repo.setBlocked('up1', { reason: 'upstream-exhausted', at: '2026-10-28T01:00:00Z' })
      await gateway.reload()
      expect(await providers.test('up1', SESSION)).toMatchObject({ ok: true })
      expect((await h.repo.get('up1'))?.blockedReason).toBeUndefined()
      expect(audited('ai-provider.clear-block')[0]).toMatchObject({
        detail: { before: { reason: 'upstream-exhausted' }, after: null, via: 're-check' },
      })
    })

    it('lock takeover writes the audit entry with its result (I-18)', async () => {
      expect(await admin.takeOver(SESSION)).toEqual({ result: 'taken' })
      expect(audited('ai-provider.lock-takeover')[0]).toMatchObject({
        actor: 'alice',
        outcome: 'ok',
        detail: { result: 'taken' },
      })
      const secondary = await h.start(false)
      const other = new GatewayAdminController(auth, audit, service, secondary)
      await expect(other.takeOver(SESSION)).rejects.toBeInstanceOf(ConflictException)
      expect(
        audited('ai-provider.lock-takeover').find((e) => e.outcome === 'denied'),
      ).toMatchObject({
        outcome: 'denied',
        detail: { result: 'holder-alive' },
      })
    })

    it('PUT prices is audited with before and after; unknown model -> 400', async () => {
      const body = { models: [{ modelId: 'm1', inPerM: 3, outPerM: 15 }] }
      await admin.setPrices('up1', body, SESSION)
      expect(audited('ai-provider.prices')[0]).toMatchObject({
        actor: 'alice',
        target: 'up1',
        detail: { before: [], after: body.models },
      })
      await expect(
        admin.setPrices('up1', { models: [{ modelId: 'zz', inPerM: 1, outPerM: 1 }] }, SESSION),
      ).rejects.toBeInstanceOf(BadRequestException)
      await expect(
        admin.setPrices('up1', { models: [{ modelId: 'm1', inPerM: -1, outPerM: 1 }] }, SESSION),
      ).rejects.toBeInstanceOf(BadRequestException)
      await expect(admin.setPrices('nope', body, SESSION)).rejects.toBeInstanceOf(NotFoundException)
    })
  })

  describe('providers', () => {
    it('save accepts the gateway fields, never blocked/imported/authMode, and audits the diff', async () => {
      await providers.update(
        'up1',
        {
          ...provider('up1', mock.url),
          budgetUsd: 50,
          warnPct: 80,
          billing: 'paid',
          blockedReason: 'none-of-yours',
          imported: true,
          authMode: 'cli-login',
        } as never,
        SESSION,
      )
      const stored = await h.repo.get('up1')
      expect(stored).toMatchObject({ budgetUsd: 50, warnPct: 80, billing: 'paid' })
      expect(stored?.blockedReason).toBeUndefined()
      expect(stored?.imported).toBeUndefined()
      expect(stored?.authMode).toBeUndefined()
      expect(audited('ai-provider.save')[0].detail).toMatchObject({
        changed: { budgetUsd: { before: null, after: 50 }, warnPct: { before: null, after: 80 } },
      })
    })

    it('a save that leaves a field out keeps it; null clears it', async () => {
      await providers.update(
        'up1',
        { ...provider('up1', mock.url), budgetUsd: 50 } as never,
        SESSION,
      )
      await providers.update('up1', { ...provider('up1', mock.url) } as never, SESSION)
      expect((await h.repo.get('up1'))?.budgetUsd).toBe(50)
      await providers.update(
        'up1',
        { ...provider('up1', mock.url), budgetUsd: null } as never,
        SESSION,
      )
      expect((await h.repo.get('up1'))?.budgetUsd).toBeUndefined()
    })

    it('a budget_since change re-seeds the budgets from the ledger', async () => {
      const seed = jest.spyOn(gateway, 'reseedBudgets')
      await providers.update('up1', { ...provider('up1', mock.url), warnPct: 70 } as never, SESSION)
      expect(seed).not.toHaveBeenCalled()
      await providers.update(
        'up1',
        { ...provider('up1', mock.url), budgetSince: '2026-10-01T00:00:00.000Z' } as never,
        SESSION,
      )
      expect(seed).toHaveBeenCalledTimes(1)
    })

    it('a proxy URL with a user or password is refused; a stored one is shown redacted', async () => {
      await expect(
        providers.update(
          'up1',
          { ...provider('up1', mock.url), proxyUrl: 'http://u:pw-secret@proxy:3128' } as never,
          SESSION,
        ),
      ).rejects.toBeInstanceOf(BadRequestException)
      await h.repo.upsert({
        ...provider('up1', mock.url),
        proxyUrl: 'http://u:pw-secret@proxy:3128',
      })
      expect(JSON.stringify(await providers.list(SESSION))).not.toContain('pw-secret')
      expect(JSON.stringify(await providers.get('up1', SESSION))).not.toContain('pw-secret')
    })

    it('reserved id mock -> 400', async () => {
      await expect(
        providers.create({ ...provider('mock', mock.url), credential: 'k' } as never, SESSION),
      ).rejects.toBeInstanceOf(BadRequestException)
    })

    it('R-38: a provider created through the API on mock #2, assigned, serves the next call', async () => {
      await providers.create(
        { ...provider('second', mock2.url), credential: SENTINEL } as never,
        SESSION,
      )
      await admin.putRoute('kb-answer', { providerId: 'second', modelId: 'm1' }, SESSION)
      await gateway.text({ purpose: 'kb-answer' }, { system: 's', userText: 'u' })
      expect(mock2.requests.filter((r) => r.method === 'POST')).toHaveLength(1)
      expect(mock.requests.filter((r) => r.method === 'POST')).toHaveLength(0)
    })
  })

  it('I-10: a gateway token presented as the session bearer is a 401', async () => {
    const token = mintToken(TOKEN_SECRET, {
      k: 'attempt',
      a: 1,
      p: ['kb-answer'],
      exp: Date.now() + 60_000,
    })
    const bearer = `Bearer ${token}`
    await expect(providers.list(bearer)).rejects.toBeInstanceOf(UnauthorizedException)
    await expect(admin.routes(bearer)).rejects.toBeInstanceOf(UnauthorizedException)
    await expect(admin.state(bearer)).rejects.toBeInstanceOf(UnauthorizedException)
  })

  it('K13: no /ai-providers* response carries the credential', async () => {
    await mock.mode('key-echo')
    await h.repo.setBlocked('up1', { reason: 'upstream-exhausted', at: '2026-10-28T01:00:00Z' })
    await gateway.reload()
    const out: unknown[] = []
    const keep = async (p: Promise<unknown>) => out.push(await p.catch((e: unknown) => e))
    await keep(providers.list(SESSION))
    await keep(providers.get('up1', SESSION))
    await keep(
      providers.update('up1', { ...provider('up1', mock.url), budgetUsd: 1 } as never, SESSION),
    )
    await keep(providers.setCredential('up1', { credential: SENTINEL }, SESSION))
    await keep(providers.test('up1', SESSION))
    await keep(
      providers.create({ ...provider('p3', mock.url), credential: SENTINEL } as never, SESSION),
    )
    await keep(providers.disable('p3', SESSION))
    await keep(providers.remove('p3', SESSION))
    await keep(admin.putRoute('kb-answer', { providerId: 'up1', modelId: 'm1' }, SESSION))
    await keep(gateway.text({ purpose: 'kb-answer' }, { system: 's', userText: 'u' }))
    await settled()
    await keep(admin.routes(SESSION))
    await keep(admin.state(SESSION))
    await keep(admin.calls({}, SESSION))
    await keep(admin.importReport(SESSION))
    await keep(admin.undoRoute('kb-answer', SESSION))
    await keep(admin.clearRoute('kb-answer', SESSION))
    await keep(admin.putGroup('backend-text', { providerId: 'up1', modelId: 'm1' }, SESSION))
    await keep(admin.settings({ verificationMode: true }, SESSION))
    await keep(admin.clearBlock('up1', SESSION))
    await keep(admin.takeOver(SESSION))
    await keep(admin.prices('up1', SESSION))
    await keep(
      admin.setPrices('up1', { models: [{ modelId: 'm1', inPerM: 1, outPerM: 2 }] }, SESSION),
    )
    const text = JSON.stringify(out, (_k, v: unknown) =>
      v instanceof Error
        ? { message: v.message, response: (v as { response?: unknown }).response }
        : v,
    )
    expect(out).toHaveLength(22)
    expect(text).not.toContain(SENTINEL)
    expect(JSON.stringify(audit.list())).not.toContain(SENTINEL)
  })
})
