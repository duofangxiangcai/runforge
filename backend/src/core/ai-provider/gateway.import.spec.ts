// The module half of the env import (design P§3.11, P-8, R-76, E4-1-6): `applyImport` resolves every
// purpose over the state after the import, compares it with the old answer, writes in one transaction
// and never overwrites. The plans here are what `buildEnvImportPlan` returns for the runbook 1.1 env
// and the openrouter-anthropic env (ai-provider-env-import/env-import.spec.ts pins that side).
import { startMockUpstream, type MockUpstream } from '../testing/mock-upstream'
import { gatewayHarness, provider } from './__fixtures__/gateway-harness'
import type { AiProvider } from './ai-provider.types'
import type { Pool } from 'pg'
import type { GatewayDeps } from './gateway.service'
import type { EnvImportPlan, ImportReportEntry } from './index'
import { PURPOSES } from './purposes'

type Queryable = Pick<Pool, 'query'>

const BRIDGE_KEY = 'SENTINEL-6c1d0f0e-2b8a-4c55-9f0e-0d1f6d4b9a11'
const OR_KEY = 'SENTINEL-0b3f8c2e-7a41-4d0e-8d5c-3e9a2f1c7b22'
const GW_KEY = 'SENTINEL-9e7a1b3c-5d2f-4a60-b8c1-4f6e0a2d3c33'
const bridgeOld = { providerId: 'bridge', baseUrlOrigin: 'http://127.0.0.1:3002', model: 'sonnet' }

const bridgeRow = (base: string) => ({
  id: 'bridge',
  displayName: 'bridge (imported)',
  providerType: 'openai-compatible' as const,
  baseUrl: base,
  authKind: 'bearer' as const,
  toolsSupported: false,
  billing: 'free' as const,
  models: [{ modelId: 'sonnet', displayName: 'sonnet', enabled: true }],
  defaultModelId: 'sonnet',
})

function runbookPlan(base: string): EnvImportPlan {
  const nulls = new Set([
    'kb-agentic',
    'kb-code-search',
    'docs-workspace',
    'requirement-workspace',
    'station6-draft',
    'attempt-agent:opencode',
    'attempt-agent:claude-code',
    'agent:ticket-investigator',
    'inner-review:opencode',
    'inner-review:claude-code',
  ])
  return {
    providers: [
      bridgeRow(base),
      {
        id: 'openrouter',
        displayName: 'openrouter (imported)',
        providerType: 'openai-compatible',
        baseUrl: 'https://openrouter.ai/api/v1',
        authKind: 'bearer',
        models: [],
      },
    ],
    credentials: [
      { providerId: 'openrouter', value: OR_KEY },
      { providerId: 'bridge', value: BRIDGE_KEY },
    ],
    routes: [
      { purposeId: 'group:backend-text', providerId: 'bridge', modelId: 'sonnet' },
      { purposeId: 'group:review-lanes', providerId: 'bridge', modelId: 'sonnet' },
      { purposeId: 'eval-judge', providerId: 'bridge', modelId: 'sonnet' },
      { purposeId: 'advisors', providerId: 'bridge', modelId: 'sonnet' },
    ],
    report: PURPOSES.filter((p) => p.id !== 'provider-test').map((p) => ({
      purposeId: p.id,
      old: nulls.has(p.id) ? null : bridgeOld,
    })),
  }
}

/** The four tables the import touches, behind the statements `applyImport` issues. */
function importDb(h: ReturnType<typeof gatewayHarness>) {
  const sealed = new Map<string, { authRef: string; ciphertext: string }>()
  const setting: { imported_at: Date | null; import_report: ImportReportEntry[] | null } = {
    imported_at: null,
    import_report: null,
  }
  const statements: string[] = []
  const q: Queryable = {
    query: (async (sql: string, params: unknown[] = []) => {
      const s = sql.trim().replace(/\s+/g, ' ')
      statements.push(`${s} ${JSON.stringify(params)}`)
      const ids = (params[0] ?? []) as string[]
      if (s.startsWith('select imported_at')) return { rows: [setting] }
      if (s.startsWith('select id from ai_provider')) {
        const have = (await h.repo.list()).map((p) => p.id)
        return { rows: ids.filter((i) => have.includes(i)).map((id) => ({ id })) }
      }
      if (s.startsWith('select provider_id as id')) {
        return { rows: ids.filter((i) => sealed.has(i)).map((id) => ({ id })) }
      }
      if (s.startsWith('select purpose_id as id')) {
        const have = (await h.routes.list()).map((r) => r.purposeId)
        return { rows: ids.filter((i) => have.includes(i)).map((id) => ({ id })) }
      }
      if (s.startsWith('insert into ai_provider (')) {
        const [
          id,
          displayName,
          providerType,
          baseUrl,
          location,
          status,
          builtin,
          authRef,
          authKind,
          defaultModelId,
          ,
          updatedAt,
          updatedBy,
          billing,
          toolsSupported,
          imported,
          authMode,
        ] = params
        await h.repo.upsert({
          id,
          displayName,
          providerType,
          baseUrl: baseUrl ?? undefined,
          location,
          status,
          builtin,
          authRef,
          authKind,
          defaultModelId: defaultModelId ?? undefined,
          models: [],
          tags: ['imported'],
          updatedAt,
          updatedBy,
          billing,
          toolsSupported,
          imported,
          authMode: authMode ?? undefined,
        } as AiProvider)
        return { rows: [] }
      }
      if (s.startsWith('insert into ai_provider_model')) {
        const p = (await h.repo.get(params[0] as string))!
        p.models.push({
          modelId: params[1] as string,
          displayName: params[2] as string,
          enabled: true,
        })
        await h.repo.upsert(p)
        return { rows: [] }
      }
      if (s.startsWith('insert into ai_purpose_route')) {
        await h.routes.upsert({
          purposeId: params[0] as string,
          providerId: params[1] as string,
          modelId: params[2] as string,
          prevProviderId: null,
          prevModelId: null,
          imported: true,
        })
        return { rows: [] }
      }
      if (s.startsWith('insert into ai_gateway_setting')) {
        setting.imported_at = new Date(params[0] as string)
        setting.import_report = JSON.parse(params[1] as string)
        return { rows: [] }
      }
      throw new Error(`unexpected statement: ${s}`)
    }) as never,
  }
  const deps: Partial<GatewayDeps> = {
    transaction: async (fn) => fn(q),
    credentials: {
      // Stands in for the AES-GCM store: only a non-reversible marker is kept.
      save: async (providerId, authRef, secret) => {
        sealed.set(providerId, { authRef, ciphertext: `sealed:${secret.value.length}` })
      },
    },
  }
  return { deps, sealed, setting, statements }
}

describe('GatewayService.applyImport', () => {
  let bridge: MockUpstream
  beforeAll(async () => {
    bridge = await startMockUpstream()
  })
  afterAll(async () => {
    expect(bridge.requests).toEqual([]) // the import makes no call (T8-T10)
    await bridge.close()
  })

  async function imported(plan = runbookPlan(`${bridge.url}/v1`)) {
    const h = gatewayHarness()
    const db = importDb(h)
    const g = await h.start(true, undefined, undefined, undefined, db.deps)
    const report = await g.applyImport(plan)
    const entry = (id: string) => report.find((e) => e.purposeId === id)!
    return { h, g, db, report, entry }
  }

  it('runbook 1.1: every purpose equal, the agentic ones refused before and now (P-8)', async () => {
    const { report, entry, h } = await imported()
    for (const e of report.filter((r) => !r.purposeId.startsWith('provider:'))) {
      expect([e.purposeId, e.equal]).toEqual([e.purposeId, true])
    }
    expect(entry('kb-agentic')).toMatchObject({
      route: 'refused: wire-mismatch',
      note: 'refused before, refused now (wire-mismatch)',
    })
    expect(entry('kb-code-search').note).toBe('refused before, refused now (wire-mismatch)')
    expect(entry('kb-answer').route).toBe('bridge/sonnet (group backend-text)')
    expect(entry('inner-review').route).toBe('bridge/sonnet (group review-lanes)')
    expect(entry('eval-judge').note).toMatch(/^shares bridge\/sonnet with its author /)
    expect(entry('docs-workspace').note).toBe('refused before, refused now (purpose-unassigned)')
    await h.stopAll()
  })

  // The dev box's backend/.env shape: ANTHROPIC_API_KEY present but empty, no KB_ANSWER_PROVIDER, a
  // claude CLI on the host. Today's selection answers every backend-text call on that CLI's own login
  // (chooseProvider -> 'cli'); env-import.spec pins that this is the plan the importer builds.
  it('a key-less env with a claude CLI: every backend-text purpose equal on the login CLI (P-8)', async () => {
    const model = 'claude-opus-4-8'
    const cliOld = { providerId: 'claude', baseUrlOrigin: '', model }
    const own = ['docs-workspace', 'requirement-workspace', 'station6-draft']
    const members = PURPOSES.filter((p) => p.group === 'backend-text' && !p.envRoutedUntilSlice2)
    const plan: EnvImportPlan = {
      providers: [
        {
          id: 'claude',
          displayName: 'claude (imported)',
          providerType: 'claude',
          authKind: 'token',
          authMode: 'cli-login',
          models: [{ modelId: model, displayName: model, enabled: true }],
          defaultModelId: model,
        },
      ],
      credentials: [],
      routes: [
        { purposeId: 'group:backend-text', providerId: 'claude', modelId: model },
        ...own.map((purposeId) => ({ purposeId, providerId: 'claude', modelId: model })),
      ],
      report: [...members.map((p) => p.id), ...own].map((purposeId) => ({
        purposeId,
        old: cliOld,
      })),
    }
    const { report, entry, g, h } = await imported(plan)
    for (const e of report.filter((r) => !r.purposeId.startsWith('provider:'))) {
      expect([e.purposeId, e.equal]).toEqual([e.purposeId, true])
    }
    expect(entry('kb-answer').route).toBe(`claude/${model} (group backend-text)`)
    expect(entry('textgen:relay').route).toBe(`claude/${model} (group backend-text)`)
    // Resolved, so first boot's verification mode is what refuses it now, not the wire.
    expect(g.routeOf({ purpose: 'agent-executor' })).toMatchObject({ code: 'paid-call-denied' })
    await h.stopAll()
  })

  it('writes routes and rows marked imported, location cloud, never "*"', async () => {
    const { h, g } = await imported()
    const routes = await h.routes.list()
    expect(routes.every((r) => r.imported && r.purposeId !== '*')).toBe(true)
    expect(await h.repo.get('bridge')).toMatchObject({ imported: true, location: 'cloud' })
    expect(g.routeOf({ purpose: 'textgen:relay' })).toMatchObject({ providerId: 'bridge' })
    await h.stopAll()
  })

  it('credentials only sealed, and no key in the report, the setting row or the statements (R-76)', async () => {
    const { db, report, h } = await imported()
    expect([...db.sealed.keys()].sort()).toEqual(['bridge', 'openrouter'])
    const dump = JSON.stringify({ report, setting: db.setting, statements: db.statements })
    for (const key of [BRIDGE_KEY, OR_KEY]) expect(dump).not.toContain(key)
    expect(h.secrets.has('aiprovider/bridge')).toBe(true) // live without a restart
    await h.stopAll()
  })

  it('a second run writes nothing and returns the stored report (idempotent)', async () => {
    const { g, db, report, h } = await imported()
    const before = db.statements.length
    expect(await g.applyImport(runbookPlan(`${bridge.url}/v1`))).toEqual(report)
    expect(db.statements.slice(before).filter((s) => s.startsWith('insert'))).toEqual([])
    expect(await h.routes.list()).toHaveLength(4)
    await h.stopAll()
  })

  it('never overwrites a provider, credential or route set on /ai-providers', async () => {
    const h = gatewayHarness()
    const db = importDb(h)
    const mine = provider('bridge', 'https://example.test/v1', {
      models: [{ modelId: 'opus', displayName: 'opus', enabled: true }],
    })
    await h.addProvider(mine, 'operator-key')
    db.sealed.set('bridge', { authRef: mine.authRef, ciphertext: 'operator' })
    await h.route('eval-judge', 'bridge', 'opus')
    const g = await h.start(true, undefined, undefined, undefined, db.deps)
    const report = await g.applyImport(runbookPlan(`${bridge.url}/v1`))
    expect(await h.repo.get('bridge')).toMatchObject({ baseUrl: 'https://example.test/v1' })
    expect(db.sealed.get('bridge')!.ciphertext).toBe('operator')
    expect((await h.routes.list()).find((r) => r.purposeId === 'eval-judge')).toMatchObject({
      modelId: 'opus',
      imported: false,
    })
    const judge = report.find((e) => e.purposeId === 'eval-judge')!
    expect(judge).toMatchObject({ equal: false, route: 'bridge/opus' })
    expect(judge.note).toContain('kept-existing')
    expect(report.find((e) => e.purposeId === 'provider:bridge')!.note).toContain(
      'kept-existing; credential kept-existing',
    )
    // A text member on the group route resolves to the kept row, which has no `sonnet`.
    expect(report.find((e) => e.purposeId === 'kb-answer')).toMatchObject({
      equal: false,
      route: 'refused: model-disabled',
    })
    await h.stopAll()
  })

  it('openrouter-anthropic: the claude-code author unassigned with the region reason, station 6 equal', async () => {
    const old = {
      providerId: 'anthropic-gateway',
      baseUrlOrigin: 'https://openrouter.ai',
      model: 'anthropic/claude-sonnet-4.5',
    }
    const plan: EnvImportPlan = {
      providers: [
        {
          id: 'anthropic-gateway',
          displayName: 'anthropic-gateway (imported)',
          providerType: 'claude',
          baseUrl: 'https://openrouter.ai/api',
          authKind: 'token',
          models: [{ modelId: old.model, displayName: old.model, enabled: true }],
          defaultModelId: old.model,
        },
      ],
      credentials: [{ providerId: 'anthropic-gateway', value: GW_KEY }],
      routes: [
        { purposeId: 'station6-draft', providerId: 'anthropic-gateway', modelId: old.model },
      ],
      report: [
        {
          purposeId: 'attempt-agent:claude-code',
          old,
          note: 'region egress of this host unproven',
        },
        { purposeId: 'station6-draft', old },
      ],
    }
    const { entry, report, h } = await imported(plan)
    expect(entry('attempt-agent:claude-code')).toMatchObject({
      equal: false,
      route: 'refused: purpose-unassigned',
    })
    expect(entry('attempt-agent:claude-code').note).toContain('region egress of this host unproven')
    expect(entry('station6-draft')).toMatchObject({
      equal: true,
      route: `anthropic-gateway/${old.model}`,
    })
    expect(JSON.stringify(report)).not.toContain(GW_KEY)
    await h.stopAll()
  })

  // The live walk's env (fixtures/walk-live.env, env-import.spec pins the plan): station 6, the only
  // workspace purpose the walk's stations call, stays on its anthropic gateway. The two reading
  // workspace purposes ran opencode on openrouter, which slice 1 does not serve: the refusal has to
  // say what to configure, because the page shows it as the row's reason.
  it('walk env: station 6 equal on the anthropic gateway, the reading workspace calls refused with what to configure', async () => {
    const model = 'deepseek/deepseek-v4.1-flash-1017'
    const gwOld = { providerId: 'anthropic-gateway', baseUrlOrigin: 'https://openrouter.ai', model }
    const orOld = { providerId: 'openrouter', baseUrlOrigin: 'https://openrouter.ai', model }
    const reading = ['docs-workspace', 'requirement-workspace']
    const plan: EnvImportPlan = {
      providers: [
        {
          id: 'anthropic-gateway',
          displayName: 'anthropic-gateway (imported)',
          providerType: 'claude',
          baseUrl: 'https://openrouter.ai/api',
          authKind: 'token',
          models: [{ modelId: model, displayName: model, enabled: true }],
          defaultModelId: model,
        },
        {
          id: 'openrouter',
          displayName: 'openrouter (imported)',
          providerType: 'openai-compatible',
          baseUrl: 'https://openrouter.ai/api/v1',
          authKind: 'bearer',
          models: [{ modelId: model, displayName: model, enabled: true }],
        },
      ],
      credentials: [
        { providerId: 'anthropic-gateway', value: GW_KEY },
        { providerId: 'openrouter', value: OR_KEY },
      ],
      routes: [
        { purposeId: 'station6-draft', providerId: 'anthropic-gateway', modelId: model },
        ...reading.map((purposeId) => ({ purposeId, providerId: 'openrouter', modelId: model })),
      ],
      report: [
        { purposeId: 'station6-draft', old: gwOld },
        ...reading.map((purposeId) => ({ purposeId, old: orOld })),
      ],
    }
    const { entry, g, h } = await imported(plan)
    expect(entry('station6-draft')).toMatchObject({
      equal: true,
      route: `anthropic-gateway/${model}`,
    })
    const fix =
      'route it to a claude-type provider (anthropic wire) or a claude CLI login (cli wire)'
    for (const id of reading) {
      expect(entry(id)).toMatchObject({ equal: false, route: 'refused: wire-mismatch' })
      expect(entry(id).note).toContain(fix)
      expect(g.routeOf({ purpose: id })).toMatchObject({
        code: 'wire-mismatch',
        message: `${id} cannot be served over the openai wire; ${fix}`,
      })
    }
    await h.stopAll()
  })

  it('first boot keeps verification on: an imported paid route is refused paid-call-denied, no call made', async () => {
    const plan = runbookPlan(`${bridge.url}/v1`)
    const paid: EnvImportPlan = {
      ...plan,
      providers: [{ ...bridgeRow(`${bridge.url}/v1`), billing: 'paid' }, plan.providers[1]],
      routes: [{ purposeId: 'group:backend-text', providerId: 'openrouter', modelId: 'm1' }],
    }
    paid.providers[1].models.push({ modelId: 'm1', displayName: 'm1', enabled: true })
    const { g, h } = await imported(paid)
    expect(await g.check({ purpose: 'kb-answer' })).toMatchObject({ code: 'paid-call-denied' })
    expect(bridge.requests).toEqual([]) // nothing was sent during the import
    await h.stopAll()
  })

  it('refuses on a secondary instance', async () => {
    const h = gatewayHarness()
    const g = await h.start(false, undefined, undefined, undefined, importDb(h).deps)
    await expect(g.applyImport(runbookPlan('http://127.0.0.1:1/v1'))).rejects.toMatchObject({
      code: 'gateway-instance-busy',
    })
    await h.stopAll()
  })
})
