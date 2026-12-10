import { AuditStore } from '../audit/audit.store'
import { GovernanceService } from '../governance/governance.service'
import { SecretStore } from '../secrets/secret-store'
import { ToolGatewayService } from '../../gateway/tool-gateway.service'
import { descriptionFor, toolsWithSchema } from '../../gateway/mcp/mcp-tool-schemas'
import { docsToolset } from './docs-toolset'
import { DocsService } from './docs.service'
import type { Identity } from '../governance/identity'

const identity: Identity = { username: 'mcp-service', role: 'service' }

const svc = {
  sources: jest.fn(async () => ({
    sources: [{ id: 'standards', label: 'L', sha: 's', index: 'i' }],
  })),
  route: jest.fn(async (input: unknown) => ({ hits: [], matched: false, sha: {}, input })),
  read: jest.fn(async (source: string, path: string) => ({ source, path, sha: 's', content: 'c' })),
}

const tools = () => docsToolset(svc as unknown as DocsService)
const tool = (name: string) => tools().find((t) => t.name === name)!

beforeEach(() => {
  jest.clearAllMocks()
})

describe('docsToolset', () => {
  it('exposes exactly sources/route/read on the docs axis, all reads, no credential', () => {
    expect(tools().map((t) => t.name)).toEqual(['docs.sources', 'docs.route', 'docs.read'])
    for (const t of tools()) {
      expect(t.axis).toBe('docs')
      expect(t.kind).toBe('read')
      // A local resource, going through no backend connector at all — the same class as kb.*. The
      // credential is used only inside DocsRepo, for a single git call; it never appears as an
      // authRef on the tool surface (the gateway resolves authRef at invoke time, and that is for
      // connectors).
      expect(t.authRef).toBeUndefined()
    }
  })

  // The pk subset note is now attached per **axis** (`descriptionFor(t.axis, …)`), and the previous
  // test already asserts the axis of these three tools, so that half of the drift risk is gone. But
  // the JSON Schema table in the MCP layer is **still indexed by name**, and when a name does not
  // match, `inputSchemaFor` silently falls back to the permissive `{properties:{}}`: the model gets
  // a tool with no description of its input parameters and then starts guessing them. This
  // assertion is the alignment check between the half of the risk that is still there and this
  // file.
  it('registers exactly the tool names the MCP layer has a schema for', () => {
    for (const t of tools()) {
      expect(toolsWithSchema()).toContain(t.name)
    }
  })

  // The cap is part of the contract, and the model can read it only from this one line: this
  // gateway does **not** send structuredContent, so under the MCP spec it must not declare an
  // outputSchema either (`rg outputSchema backend/src` = 0 hits). That makes the title the **only**
  // channel carrying the contract "if truncated shows up in the result, the answer is incomplete" —
  // quietly change the title back to the old one and the model has no way left of knowing that what
  // it got is a truncated copy, while all tests still stay green.
  // The assertion is written against descriptionFor rather than the bare title: this string is what
  // the client gets, and any stage in between that swallows this sentence is the same defect.
  it('carries the truncation contract all the way to what the model reads', () => {
    const described = descriptionFor(tool('docs.route').axis, tool('docs.route').title)
    expect(described).toContain('truncated')
    expect(described).toContain('capped')
  })

  it('rejects a task outside the closed enum rather than routing to nothing', async () => {
    await expect(
      tool('docs.route').handler({
        identity,
        tool: 'docs.route',
        input: { task: 'vibes', repo: 'r' },
      }),
    ).rejects.toThrow(/task/)
    expect(svc.route).not.toHaveBeenCalled()
  })

  it('requires the repo identifier — Q1 makes it mandatory', async () => {
    await expect(
      tool('docs.route').handler({ identity, tool: 'docs.route', input: { task: 'commit' } }),
    ).rejects.toThrow(/repo/)
  })

  it('passes task, repo and language through', async () => {
    const out = (await tool('docs.route').handler({
      identity,
      tool: 'docs.route',
      input: { task: 'edit-code', repo: 'workbench-demo/x', language: 'node' },
    })) as { input: unknown }
    expect(out.input).toEqual({
      task: 'edit-code',
      repo: 'workbench-demo/x',
      language: 'node',
      source: undefined,
    })
  })

  it('refuses a present-but-unusable optional rather than silently ignoring the filter', async () => {
    // If `source` were silently dropped, the caller would believe it had narrowed the query to one
    // source while in fact everything was searched — a silent retrieval that does not match the
    // request, exactly the kind of failure that §6.1 of the design is meant to rule out.
    await expect(
      tool('docs.route').handler({
        identity,
        tool: 'docs.route',
        input: { task: 'commit', repo: 'r', source: 42 },
      }),
    ).rejects.toThrow(/source/)
  })

  it('requires both source and path on read', async () => {
    await expect(
      tool('docs.read').handler({ identity, tool: 'docs.read', input: { path: 'a.md' } }),
    ).rejects.toThrow(/source/)
    await expect(
      tool('docs.read').handler({ identity, tool: 'docs.read', input: { source: 'standards' } }),
    ).rejects.toThrow(/path/)
  })

  it('names the failing tool in a validation error — the model has to be able to fix its own call', async () => {
    const err = (await Promise.resolve(
      tool('docs.read').handler({ identity, tool: 'docs.read', input: {} }),
    ).catch((e: unknown) => e)) as Error
    expect(err.message).toContain('docs.read')
  })

  it('reads through to the service', async () => {
    expect(
      await tool('docs.read').handler({
        identity,
        tool: 'docs.read',
        input: { source: 'standards', path: 'git-convention.md' },
      }),
    ).toEqual({ source: 'standards', path: 'git-convention.md', sha: 's', content: 'c' })
  })

  it('lists sources with no input at all', async () => {
    expect(
      await tool('docs.sources').handler({ identity, tool: 'docs.sources', input: {} }),
    ).toEqual({ sources: [{ id: 'standards', label: 'L', sha: 's', index: 'i' }] })
  })
})

// End-to-end: the three docs tools through the **real** governance front door. docs.* and kb.* go
// through the same envelope and the same audit trail — MCP is only a second transport layer, never
// a second door that bypasses the gateway.
describe('docs axis through the gateway envelope', () => {
  const wang: Identity = { username: 'wang', role: 'CN Developer', side: 'CN' }
  let audit: AuditStore
  let gateway: ToolGatewayService

  beforeEach(() => {
    audit = new AuditStore()
    const gov = new GovernanceService(audit)
    const docs = new DocsService([
      {
        id: 'standards',
        cfg: {
          id: 'standards',
          label: 'Engineering standards',
          remote: 'https://git.test/standards.git',
          indexPath: 'index.md',
          kind: 'markdown-index',
        },
        repo: {
          ensure: async () => undefined,
          pull: async () => undefined,
          sha: async () => 'sha-standards',
          readFile: async () => '- [Git convention](git-convention.md) — Conventional Commits',
        },
      },
    ])
    gateway = new ToolGatewayService(gov, audit, new SecretStore(), docsToolset(docs))
    gateway.onModuleInit()
  })

  it('lists the three docs tools on the docs axis with no credential reference', () => {
    const list = gateway.list()
    expect(list).toHaveLength(3)
    expect(list.map((t) => t.name)).toEqual(['docs.sources', 'docs.route', 'docs.read'])
    for (const t of list) {
      expect(t).toMatchObject({ axis: 'docs', kind: 'read' })
      expect('authRef' in t).toBe(false)
    }
  })

  it('routes through the envelope and audits one ok read', async () => {
    const result = await gateway.invoke({
      identity: wang,
      tool: 'docs.route',
      input: { task: 'commit', repo: 'workbench-demo/ai-workbench' },
    })
    expect(result.data).toMatchObject({
      matched: true,
      sha: { standards: 'sha-standards' },
    })
    const log = audit.list({ actor: 'wang' })
    expect(log).toHaveLength(1)
    expect(log[0]).toMatchObject({ action: 'docs.route', target: 'docs.route', outcome: 'ok' })
  })

  // What this assertion means has not changed: a rejected call has to be visible in the audit log
  // and must never end up looking like "we looked it up, there was nothing." What changed is the
  // layer it is now rejected at — input validation moved into `ToolGatewayService.invoke` (so that
  // the REST front door and the agent SPI no longer slip past the validation that lives in MCP), so
  // `task: 'vibes'` is blocked before the tool ever runs: the record changes from `error` (ran and
  // failed) to `denied` (never let in at the door), consistent with the "unknown tool" case.
  it('audits a rejected call as denied rather than letting it look like an empty answer', async () => {
    await expect(
      gateway.invoke({ identity: wang, tool: 'docs.route', input: { task: 'vibes', repo: 'r' } }),
    ).rejects.toThrow(/task/)
    const [entry] = audit.list({ actor: 'wang' })
    expect(entry).toMatchObject({ action: 'docs.route', target: 'docs.route', outcome: 'denied' })
    expect(entry.outcome).not.toBe('ok')
  })
})
