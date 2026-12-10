import { mockExtensions } from './mock-extensions'
import { DescriptorRejectedError, RegistryService } from './registry.service'
import { SUPPORTED_CONTRACT_MAJOR } from './version'

describe('RegistryService', () => {
  let registry: RegistryService

  beforeEach(() => {
    registry = new RegistryService()
    registry.registerAll(mockExtensions())
  })

  it('lists only enabled extensions — hides disabled and deprecated', () => {
    const ids = registry.list().map((d) => d.id)
    expect(ids).toEqual(expect.arrayContaining(['erpnext-relay', 'gitlab', 'diagram-agent']))
    expect(ids).not.toContain('confluence-kb') // disabled
    expect(ids).not.toContain('review-agent-v1') // deprecated
  })

  it('describes the erpnext relay connector as HD Ticket with no service credential', () => {
    const d = registry.resolve('erpnext-relay')!
    expect(d).toMatchObject({ mode: 'native', impl: 'ErpNextRelayConnector' })
    expect(d.authRef).toBeUndefined()
    expect(d.capabilities).toEqual(expect.arrayContaining(['erpnext.relay.update']))
    expect(d.capabilities).not.toContain('erpnext.relay.create')
  })

  it('keeps a deprecated extension resolvable (binding survives) with its replacedBy', () => {
    const d = registry.resolve('review-agent-v1')
    expect(d?.status).toBe('deprecated')
    expect(d?.replacedBy).toBe('review-agent-v2')
  })

  it('hides a disabled extension from resolve as well as from the list', () => {
    expect(registry.resolve('confluence-kb')).toBeUndefined()
    expect(registry.resolve('unknown')).toBeUndefined()
  })

  it('exposes the combined, sorted, de-duplicated capability surface (curated only)', () => {
    const caps = registry.capabilities()
    expect(caps).toContain('gitlab.mr.comment')
    expect(caps).toContain('agent.run.diagram')
    expect(caps).not.toContain('confluence.page.read') // from the disabled extension
    expect(caps).not.toContain('agent.run.review') // from the deprecated extension
    expect([...caps]).toEqual([...caps].sort()) // sorted
  })

  it('refuses a malformed manifest with a clean error and no partial register', () => {
    const fresh = new RegistryService()
    expect(() => fresh.register({ id: 'broken', kind: 'connector' })).toThrow(
      DescriptorRejectedError,
    )
    expect(fresh.has('broken')).toBe(false)
  })

  // "Load many; the first refusal aborts (a manifest set is all-or-nothing at boot)" is the contract
  // registerAll states, and register() mutates the map as it goes — so a refusal in the middle used
  // to leave the earlier manifests registered and the caller holding a half-loaded registry with no
  // way to learn which ids got in.
  it('registerAll leaves nothing behind when a later manifest is refused', () => {
    const fresh = new RegistryService()
    const [first, second] = mockExtensions()
    expect(() => fresh.registerAll([first, second, { id: 'broken', kind: 'connector' }])).toThrow(
      DescriptorRejectedError,
    )
    expect(fresh.list()).toEqual([])
    expect(fresh.has((first as { id: string }).id)).toBe(false)
    expect(fresh.has((second as { id: string }).id)).toBe(false)
  })

  it('registerAll rolls back only what this call added', () => {
    const fresh = new RegistryService()
    const [first, second] = mockExtensions()
    fresh.registerAll([first])
    expect(() => fresh.registerAll([second, { id: 'broken', kind: 'connector' }])).toThrow(
      DescriptorRejectedError,
    )
    expect(fresh.has((first as { id: string }).id)).toBe(true)
    expect(fresh.has((second as { id: string }).id)).toBe(false)
  })

  it('version-gates: refuses an incompatible contract major', () => {
    const fresh = new RegistryService()
    expect(() =>
      fresh.register({
        id: 'future',
        kind: 'agent',
        contractVersion: `${SUPPORTED_CONTRACT_MAJOR + 1}.0.0`,
        displayName: 'Future agent',
        location: 'local',
        status: 'enabled',
        capabilities: ['agent.run.future'],
        tags: [],
        provider: 'mock',
        executorProvider: 'mock',
        toolset: ['kb.search'],
      }),
    ).toThrow(/incompatible contractVersion/)
    expect(fresh.has('future')).toBe(false)
  })

  it('refuses a duplicate id rather than silently overwriting', () => {
    expect(() => registry.register(mockExtensions()[0])).toThrow(/duplicate id/)
  })

  // The runtime-managed path (REQ-0030): provider descriptors are upserted/removed, unlike the strict
  // boot manifests which reject duplicates.
  it('upsert replaces an existing descriptor instead of rejecting it', () => {
    const fresh = new RegistryService()
    fresh.register(agentRaw({ id: 'p:m', displayName: 'A' }))
    const updated = fresh.upsert(agentRaw({ id: 'p:m', displayName: 'B' }))
    expect(updated.displayName).toBe('B')
    expect(fresh.resolve('p:m')?.displayName).toBe('B')
  })

  it('upsert still refuses a malformed or contract-incompatible descriptor', () => {
    const fresh = new RegistryService()
    expect(() => fresh.upsert({ id: 'x' })).toThrow(DescriptorRejectedError)
    expect(fresh.has('x')).toBe(false)
  })

  it('remove deletes a descriptor and reports prior existence', () => {
    const fresh = new RegistryService()
    fresh.register(agentRaw({ id: 'p:m' }))
    expect(fresh.remove('p:m')).toBe(true)
    expect(fresh.remove('p:m')).toBe(false)
    expect(fresh.has('p:m')).toBe(false)
  })
})

// A minimal valid agent descriptor for the managed-path tests.
function agentRaw(over: { id: string; displayName?: string }): Record<string, unknown> {
  return {
    id: over.id,
    kind: 'agent',
    contractVersion: '1.0.0',
    displayName: over.displayName ?? 'Provider model',
    location: 'cloud',
    status: 'enabled',
    capabilities: ['agent.run.generate'],
    tags: [],
    provider: 'claude',
    model: 'm',
    executorProvider: 'real',
    toolset: ['kb.search'],
  }
}
