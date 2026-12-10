import type { ConnectorDescriptor } from './descriptor'
import { FederatedConnector } from './federated-connector'
import type { UpstreamMcpClient, UpstreamTool } from './federated-connector'
import type { CallContext } from './spi'

const desc: ConnectorDescriptor = {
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
}

const tools: UpstreamTool[] = [
  { name: 'mr.read', kind: 'read', title: 'Read MR' },
  { name: 'mr.comment', kind: 'write', title: 'Comment on MR' },
  { name: 'mr.merge', kind: 'write', title: 'Merge MR' }, // not white-listed
]

// Two different upstream clients standing in for two deployments of the same backend (e.g.
// self-hosted vs cloud). They wire to different `restBase`s and return different payloads, but expose
// the same white-listed tool *names* — the substitution the replaceability invariant must survive.
const upstreamA: UpstreamMcpClient = {
  listTools: () => tools,
  callTool: (name) => Promise.resolve({ via: 'self-hosted', name }),
}
const upstreamB: UpstreamMcpClient = {
  listTools: () => [...tools].reverse(),
  callTool: (name) => Promise.resolve({ via: 'cloud', name }),
}

const ctx: CallContext = { identity: { username: 'wang', role: 'CN Developer' } }

describe('FederatedConnector', () => {
  it('exposes only white-listed upstream tools, rewritten under the namespace', () => {
    const conn = new FederatedConnector(desc, upstreamA)
    const names = conn.tools().map((t) => t.name)
    expect(names).toEqual(expect.arrayContaining(['gitlab.mr.read', 'gitlab.mr.comment']))
    expect(names).not.toContain('gitlab.mr.merge') // filtered out — not white-listed
  })

  it('refuses to invoke a tool outside the curated surface even by its external id', async () => {
    const conn = new FederatedConnector(desc, upstreamA)
    await expect(conn.invoke('gitlab.mr.merge', undefined, ctx)).rejects.toThrow(/not exposed/)
    await expect(conn.invoke('gitlab.unknown', undefined, ctx)).rejects.toThrow(/not exposed/)
  })

  it('invokes a white-listed tool by external id, mapping back to the upstream name', async () => {
    const conn = new FederatedConnector(desc, upstreamA)
    const result = await conn.invoke('gitlab.mr.read', undefined, ctx)
    expect(result).toMatchObject({ tool: 'gitlab.mr.read', outcome: 'ok' })
    expect(result.data).toMatchObject({ name: 'mr.read' })
  })

  // The tested replaceability invariant (DESIGN-0014-D §Non-functional): swapping the upstream leaves
  // the external surface and the descriptor's capability ids unchanged.
  it('keeps external ids and capabilities stable when the upstream client is swapped', () => {
    const a = new FederatedConnector(desc, upstreamA)
    const b = new FederatedConnector(desc, upstreamB)
    const sorted = (conn: FederatedConnector) =>
      conn
        .tools()
        .map((t) => t.name)
        .sort()
    expect(sorted(a)).toEqual(sorted(b))
    expect(a.descriptor().capabilities).toEqual(b.descriptor().capabilities)
  })

  it('rejects a non-federated descriptor', () => {
    const native = { ...desc, mode: 'native' as const }
    expect(() => new FederatedConnector(native, upstreamA)).toThrow(/federated/)
  })
})
