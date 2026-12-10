import type { Descriptor } from './descriptor'
import { validateDescriptor } from './descriptor.validation'

const connector = (): Descriptor => ({
  id: 'gitlab',
  kind: 'connector',
  contractVersion: '1.0.0',
  displayName: 'GitLab',
  location: 'cloud',
  status: 'enabled',
  authRef: 'gitlab-svc',
  capabilities: ['gitlab.mr.read', 'gitlab.mr.comment'],
  tags: ['gitlab'],
  mode: 'federated',
  upstream: 'mock://gitlab',
  namespace: 'gitlab',
  whitelist: ['mr.read', 'mr.comment'],
})

const agent = (): Descriptor => ({
  id: 'diagram-agent',
  kind: 'agent',
  contractVersion: '1.0.0',
  displayName: 'Diagram agent',
  location: 'local',
  status: 'enabled',
  capabilities: ['agent.run.diagram'],
  tags: ['agent'],
  provider: 'mock',
  executorProvider: 'mock',
  toolset: ['kb.search'],
})

describe('validateDescriptor', () => {
  it('accepts a valid federated connector and a valid agent', () => {
    expect(validateDescriptor(connector()).ok).toBe(true)
    expect(validateDescriptor(agent()).ok).toBe(true)
  })

  it('rejects a non-object', () => {
    const r = validateDescriptor(null)
    expect(r.ok).toBe(false)
  })

  it('collects every error at once (no partial acceptance)', () => {
    const r = validateDescriptor({ kind: 'connector', mode: 'federated' })
    expect(r.ok).toBe(false)
    if (!r.ok) {
      // id, contractVersion, displayName, location, status, capabilities, tags, federated fields…
      expect(r.errors.length).toBeGreaterThan(5)
    }
  })

  it('refuses a non-namespaced capability id', () => {
    const r = validateDescriptor({ ...connector(), capabilities: ['notnamespaced'] })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors.some((e) => e.includes('not namespaced'))).toBe(true)
  })

  it('requires replacedBy on a deprecated descriptor', () => {
    const r = validateDescriptor({ ...connector(), status: 'deprecated' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors.some((e) => e.includes('replacedBy'))).toBe(true)
  })

  it('refuses a federated connector without a whitelist (no implicit allow-all)', () => {
    const noWhitelist: Record<string, unknown> = { ...connector() }
    delete noWhitelist.whitelist
    const r = validateDescriptor(noWhitelist)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors.some((e) => e.includes('whitelist'))).toBe(true)
  })

  it('requires impl on a native connector', () => {
    const r = validateDescriptor({
      ...connector(),
      mode: 'native',
      whitelist: undefined,
      upstream: undefined,
      namespace: undefined,
    })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors.some((e) => e.includes('impl'))).toBe(true)
  })

  it('refuses a malformed contractVersion', () => {
    const r = validateDescriptor({ ...agent(), contractVersion: '1.0' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors.some((e) => e.includes('contractVersion'))).toBe(true)
  })

  it('refuses an agent with an empty toolset', () => {
    const r = validateDescriptor({ ...agent(), toolset: [] })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors.some((e) => e.includes('toolset'))).toBe(true)
  })
})

// The envelope and the kind-specific required fields were checked, and then `raw as unknown as
// Descriptor` claimed the OPTIONAL and nested fields as well — `restBase`, `writeScope`, `model`,
// `endpoint`, `localOnly`, `replacedBy`. A manifest could carry any of them at any type and still be
// handed downstream as a well-typed Descriptor, where reading e.g. `descriptor.writeScope.allow`
// throws on a value the validator declared sound. The validator is the schema gate; a field it does
// not look at is a field nothing looks at.
describe('validateDescriptor, the optional and nested fields', () => {
  const withFields = (over: Record<string, unknown>): unknown => ({ ...connector(), ...over })

  it('refuses a writeScope that is not an object', () => {
    const r = validateDescriptor(withFields({ mode: 'native', impl: 'x', writeScope: 'yes' }))
    expect(r.ok).toBe(false)
  })

  it('refuses a writeScope missing enabled or allow, or with the wrong types', () => {
    const base = { mode: 'native', impl: 'x' }
    expect(validateDescriptor(withFields({ ...base, writeScope: {} })).ok).toBe(false)
    expect(
      validateDescriptor(withFields({ ...base, writeScope: { enabled: 'yes', allow: [] } })).ok,
    ).toBe(false)
    expect(
      validateDescriptor(withFields({ ...base, writeScope: { enabled: true, allow: [1] } })).ok,
    ).toBe(false)
  })

  it('accepts a well-formed writeScope', () => {
    const r = validateDescriptor(
      withFields({ mode: 'native', impl: 'x', writeScope: { enabled: true, allow: ['a.b'] } }),
    )
    expect(r.ok).toBe(true)
  })

  it('refuses a non-string restBase on a native connector', () => {
    expect(validateDescriptor(withFields({ mode: 'native', impl: 'x', restBase: 7 })).ok).toBe(
      false,
    )
    expect(
      validateDescriptor(withFields({ mode: 'native', impl: 'x', restBase: 'mock://x' })).ok,
    ).toBe(true)
  })

  it('refuses a non-string model or endpoint and a non-boolean localOnly on an agent', () => {
    expect(validateDescriptor({ ...agent(), model: 5 }).ok).toBe(false)
    expect(validateDescriptor({ ...agent(), endpoint: {} }).ok).toBe(false)
    expect(validateDescriptor({ ...agent(), localOnly: 'yes' }).ok).toBe(false)
    expect(
      validateDescriptor({ ...agent(), model: 'm', endpoint: 'http://x', localOnly: true }).ok,
    ).toBe(true)
  })

  it('refuses a non-string replacedBy even on a descriptor that is not deprecated', () => {
    expect(validateDescriptor(withFields({ replacedBy: 3 })).ok).toBe(false)
  })

  it('names every bad optional field at once, like the required ones', () => {
    const r = validateDescriptor({ ...agent(), model: 5, endpoint: 5, localOnly: 5 })
    expect(r.ok).toBe(false)
    expect(r.ok === false && r.errors).toHaveLength(3)
  })
})
