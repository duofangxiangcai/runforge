import { AuditStore } from '../audit/audit.store'
import { GovernanceService } from '../governance/governance.service'
import { SecretStore } from '../secrets/secret-store'
import { ToolGatewayService } from '../../gateway/tool-gateway.service'
import type { Identity } from '../governance/identity'
import { InMemoryKbStore } from './in-memory-kb-store'
import { KbIngestor } from './kb-ingestor'
import { KbReadService } from './kb-read.service'
import { KbSearchService } from './kb-search.service'
import { KbVisibilityService } from './kb-visibility.service'
import { kbToolset } from './kb-toolset'
import { MockSourceReader } from './source-reader'
import type { SearchResult } from './kb-shape'

// End-to-end: the real KB search tool (over an ingested index) exposed through the *real* governance
// front door — the same envelope every other tool passes (DESIGN-0014-C §Reader). Proves the knowledge
// axis is a drop-in for the mock `kb.search` and that a KB search is governed + audited like any call.
describe('KB axis through the gateway envelope', () => {
  let audit: AuditStore
  let gateway: ToolGatewayService
  const wang: Identity = { username: 'wang', role: 'CN Developer', side: 'CN' }

  beforeEach(async () => {
    audit = new AuditStore()
    const gov = new GovernanceService(audit)
    const secrets = new SecretStore()
    const store = new InMemoryKbStore()
    await new KbIngestor(
      store,
      new MockSourceReader(),
      undefined,
      () => '2026-06-08T00:00:00Z',
    ).ingestAll()
    const visibility = new KbVisibilityService()
    const search = new KbSearchService(store, visibility)
    const read = new KbReadService(store, search, visibility)
    gateway = new ToolGatewayService(gov, audit, secrets, kbToolset(search, read))
    gateway.onModuleInit()
  })

  it('lists the kb.search and kb.read tools with no credential reference — search + fetch is a pair', () => {
    const list = gateway.list()
    expect(list).toHaveLength(2)
    expect(list[0]).toMatchObject({ name: 'kb.search', axis: 'kb', kind: 'read' })
    expect(list[1]).toMatchObject({ name: 'kb.read', axis: 'kb', kind: 'read' })
    expect(list.every((tool) => !('authRef' in tool))).toBe(true)
  })

  it('serves cited hybrid hits with an "as of" through the envelope and audits one ok read', async () => {
    const result = await gateway.invoke({
      identity: wang,
      tool: 'kb.search',
      input: { q: 'sepa mandate export' },
    })
    const data = result.data as SearchResult
    expect(data.asOf).toBe('2026-06-08T00:00:00Z')
    expect(data.hits.length).toBeGreaterThan(0)
    expect(data.hits.map((h) => h.via.documentId)).toContain('confluence:billing/sepa-mandate')
    expect(data.hits[0].citation).toMatch(/:\/\/.+#/) // flattened source://path#anchor citation
    const log = audit.list({ actor: 'wang' })
    expect(log).toHaveLength(1)
    expect(log[0]).toMatchObject({ action: 'kb.search', target: 'kb.search', outcome: 'ok' })
  })

  it('honours a result limit passed through the gateway input', async () => {
    const result = await gateway.invoke({
      identity: wang,
      tool: 'kb.search',
      input: { q: 'billing', limit: 1 },
    })
    expect((result.data as SearchResult).hits).toHaveLength(1)
  })
})

// `kb.read` completes the search/fetch pair at the gateway boundary: `kb.search` locates a citation,
// `kb.read` expands it. Neither service under test is invoked for real here — these doubles only
// need to satisfy the two call shapes `kbToolset` wires up (§ Task 6 brief).
describe('kb.read (G2 — locate AND expand)', () => {
  const identity = { username: 'alice', role: 'dev' }
  const searchStub = {} as unknown as KbSearchService
  const readStub = {} as unknown as KbReadService

  it('is registered alongside kb.search — search/fetch is a hard pairing', () => {
    const names = kbToolset(searchStub, readStub).map((t) => t.name)
    expect(names).toEqual(['kb.search', 'kb.read'])
  })

  it('is a read tool on the kb axis with no backend credential', () => {
    const tool = kbToolset(searchStub, readStub).find((t) => t.name === 'kb.read')!
    expect(tool.kind).toBe('read')
    expect(tool.axis).toBe('kb')
    expect(tool.authRef).toBeUndefined()
  })

  it('with an anchor, resolves that one section', async () => {
    const calls: unknown[][] = []
    const read = {
      resolveCitation: (...a: unknown[]) => {
        calls.push(a)
        return Promise.resolve({ anchor: 'Export' })
      },
      getDocument: () => Promise.resolve(undefined),
    } as unknown as KbReadService
    const tool = kbToolset(searchStub, read).find((t) => t.name === 'kb.read')!
    await tool.handler({
      identity,
      tool: 'kb.read',
      input: { documentId: 'confluence:billing/sepa', anchor: 'Export' },
    })
    expect(calls[0]).toEqual(['confluence:billing/sepa', 'Export', 'alice'])
  })

  it('without an anchor, reads the whole document', async () => {
    const calls: unknown[][] = []
    const read = {
      getDocument: (...a: unknown[]) => {
        calls.push(a)
        return Promise.resolve({ id: 'x' })
      },
      resolveCitation: () => Promise.resolve(undefined),
    } as unknown as KbReadService
    const tool = kbToolset(searchStub, read).find((t) => t.name === 'kb.read')!
    await tool.handler({
      identity,
      tool: 'kb.read',
      input: { documentId: 'confluence:billing/sepa' },
    })
    expect(calls[0]).toEqual(['confluence:billing/sepa', 'alice'])
  })

  it('without an anchor, passes a named revision on to the whole-document read', async () => {
    const calls: unknown[][] = []
    const read = {
      getDocument: (...a: unknown[]) => {
        calls.push(a)
        return Promise.resolve({ id: 'x' })
      },
      resolveCitation: () => Promise.resolve(undefined),
    } as unknown as KbReadService
    const tool = kbToolset(searchStub, read).find((t) => t.name === 'kb.read')!
    await tool.handler({
      identity,
      tool: 'kb.read',
      input: { documentId: 'confluence:billing/sepa', revision: 'abc123' },
    })
    expect(calls[0]).toEqual(['confluence:billing/sepa', 'alice', 'abc123'])
  })

  it('treats an empty-string anchor as absent — reads the whole document, not a lookup', async () => {
    const calls: unknown[][] = []
    const read = {
      getDocument: (...a: unknown[]) => {
        calls.push(a)
        return Promise.resolve({ id: 'x' })
      },
      resolveCitation: () => Promise.resolve(undefined),
    } as unknown as KbReadService
    const tool = kbToolset(searchStub, read).find((t) => t.name === 'kb.read')!
    await tool.handler({
      identity,
      tool: 'kb.read',
      input: { documentId: 'confluence:billing/sepa', anchor: '' },
    })
    expect(calls[0]).toEqual(['confluence:billing/sepa', 'alice'])
  })

  it('passes the caller identity through — never a hardcoded principal (§6 seam)', async () => {
    const seen: string[] = []
    const read = {
      getDocument: (_id: string, u: string) => {
        seen.push(u)
        return Promise.resolve(undefined)
      },
      resolveCitation: () => Promise.resolve(undefined),
    } as unknown as KbReadService
    const tool = kbToolset(searchStub, read).find((t) => t.name === 'kb.read')!
    await tool.handler({
      identity: { username: 'bob', role: 'dev' },
      tool: 'kb.read',
      input: { documentId: 'd' },
    })
    expect(seen).toEqual(['bob'])
  })
})
