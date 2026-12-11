import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { AttemptLedger } from './attempt-ledger'
import {
  DOCS_SOURCES_URI,
  MCP_PRINCIPAL,
  MCP_TOOL_AXES,
  buildMcpServer,
  isExposedAxis,
} from './mcp-server.factory'
import type { McpServerOwner } from './mcp-server.factory'
import { MAX_SEARCH_LIMIT } from './mcp-tool-schemas'
import { AuditStore } from '../../core/audit/audit.store'
import { GovernanceService } from '../../core/governance/governance.service'
import { SecretStore } from '../../core/secrets/secret-store'
import { DOC_TASKS } from '../../core/docs/docs.types'
import { DEGRADED_REASONS } from '../../core/kb/kb-shape'
import { kbToolset } from '../../core/kb/kb-toolset'
import { ToolGatewayService } from '../tool-gateway.service'
import type { DegradedReason } from '../../core/kb/kb-shape'
import type { ToolAxis } from '../tool'

// Driven over a **real** MCP handshake (InMemoryTransport links a Client to our Server), not by
// reaching into `server._requestHandlers`. Poking the private handler map would keep passing after
// the SDK renamed the field while testing nothing, and it asserts on our wiring rather than on what
// a client actually receives. Here initialize + request/response run for real.
// The list deliberately mirrors the REAL assembled toolset: the two knowledge axes, the prompt
// resource, and the four-system relays — including the bounded WRITES. A stub holding only the
// tools we intend to expose could not tell an axis filter from no filter at all.
function gatewayStub(calls: unknown[] = []) {
  return {
    list: () => [
      { name: 'kb.search', axis: 'kb', kind: 'read', action: 'kb.search', title: 'Search the KB' },
      { name: 'docs.route', axis: 'docs', kind: 'read', action: 'docs.route', title: 'Route docs' },
      {
        name: 'docs.sources',
        axis: 'docs',
        kind: 'read',
        action: 'docs.sources',
        title: 'List docs sources',
      },
      {
        name: 'prompt.read',
        axis: 'prompt',
        kind: 'read',
        action: 'prompt.read',
        title: 'Resolve a capability prompt',
      },
      {
        name: 'erpnext.relay.read',
        axis: 'erpnext',
        kind: 'read',
        action: 'relay.read',
        title: 'Read a relay ticket',
      },
      {
        name: 'erpnext.relay.create',
        axis: 'erpnext',
        kind: 'write',
        action: 'relay.create',
        title: 'Create a relay ticket',
      },
      {
        name: 'gitlab.mr.comment',
        axis: 'gitlab',
        kind: 'write',
        action: 'mr.comment',
        title: 'Comment on a merge request',
      },
    ],
    invoke: async (ctx: unknown) => {
      calls.push(ctx)
      return { tool: 'kb.search', outcome: 'ok', data: { hits: [] } }
    },
  }
}

const open: { close: () => Promise<void> }[] = []

// The editor shape, unchanged for every case that had one before the attempt route existed: a
// gateway and, optionally, the late-assigned session id.
async function connect(gateway: unknown, sessionId?: () => string | undefined): Promise<Client> {
  return connectAs(gateway, { kind: 'editor', sessionId })
}

async function connectAs(gateway: unknown, owner: McpServerOwner): Promise<Client> {
  const server = buildMcpServer(gateway as ToolGatewayService, undefined, owner)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'spec-client', version: '0.0.0' })
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  open.push(client, server)
  return client
}

afterEach(async () => {
  while (open.length > 0) {
    await open.pop()?.close()
  }
})

describe('buildMcpServer', () => {
  it('lists every knowledge-axis gateway tool as an MCP tool, with an input schema', async () => {
    const client = await connect(gatewayStub())
    const out = await client.listTools()
    expect(out.tools.map((t) => t.name)).toEqual([
      'kb.search',
      'docs.route',
      'docs.sources',
      'prompt.read',
    ])
    expect(out.tools[0].inputSchema.type).toBe('object')
    expect(out.tools[0].description).toBe('Search the KB')
  })

  it('tells the client that the docs view is a documents-only subset of pk', async () => {
    const client = await connect(gatewayStub())
    const out = await client.listTools()
    const docs = out.tools.find((t) => t.name === 'docs.route')
    expect(docs?.description).toContain('documents-only subset')
  })

  // `inputSchema.type === 'object'` above is true of the permissive placeholder too, so on its own
  // it does not notice this call site dropping `inputSchemaFor` entirely — and a tool that reaches
  // the model with no declared parameters is a tool the model starts guessing at. The closed
  // DOC_TASKS enum in particular is the whole Q1 argument (a task outside it is a caller error, not
  // "nothing documented"), and it only reaches a client through this one line.
  it('hands each tool its real schema, not the permissive placeholder', async () => {
    const client = await connect(gatewayStub())
    const out = await client.listTools()
    const route = out.tools.find((t) => t.name === 'docs.route')!
    const props = route.inputSchema.properties as Record<string, { enum?: string[] }>
    expect(props.task.enum).toEqual([...DOC_TASKS])
    expect(route.inputSchema.required).toEqual(['task', 'repo'])
  })

  it('routes tools/call through the gateway envelope, never around it', async () => {
    const calls: any[] = []
    const client = await connect(gatewayStub(calls))
    await client.callTool({ name: 'kb.search', arguments: { q: 'sepa' } })
    expect(calls[0].tool).toBe('kb.search')
    expect(calls[0].input).toEqual({ q: 'sepa' })
  })

  it('returns the gateway payload as a text content block', async () => {
    const client = await connect(gatewayStub())
    const out = await client.callTool({ name: 'kb.search', arguments: { q: 'sepa' } })
    expect(out.isError).toBeFalsy()
    expect(out.content).toEqual([{ type: 'text', text: JSON.stringify({ hits: [] }) }])
  })

  it('always passes a username — the §6 seam must not be bypassed', async () => {
    const calls: any[] = []
    const client = await connect(gatewayStub(calls))
    await client.callTool({ name: 'kb.search', arguments: { q: 'sepa' } })
    expect(calls[0].identity).toEqual(MCP_PRINCIPAL)
    expect(MCP_PRINCIPAL.username).toBe('mcp-service')
  })

  // The caveat has to follow the AXIS, the way the tools/list filter twenty lines up already does.
  // A fourth docs tool is the realistic next change to this surface, and if the annotation is keyed
  // to a list of the three names that exist today, that tool ships advertised as `paradise-knowledge`
  // with nothing saying it is a documents-only subset — silently, since a name missing from a list
  // only makes the annotation apply to fewer tools. No assertion above can see it: they all name the
  // three tools the list already holds.
  it('annotates a docs tool this file has never heard of, because the axis is what decides', async () => {
    const withFourth = {
      ...gatewayStub(),
      list: () => [
        ...gatewayStub().list(),
        {
          name: 'docs.search',
          axis: 'docs',
          kind: 'read',
          action: 'docs.search',
          title: 'Search the docs',
        },
      ],
    }
    const client = await connect(withFourth)
    const out = await client.listTools()
    const fourth = out.tools.find((t) => t.name === 'docs.search')!
    expect(fourth.description).toContain('Search the docs')
    expect(fourth.description).toContain('documents-only subset')
    // …and the axis line still holds in the other direction: kb is not docs.
    expect(out.tools.find((t) => t.name === 'kb.search')!.description).not.toContain(
      'documents-only subset',
    )
  })

  it('mounts docs://sources as a resource so the client sees the source list without a tool call', async () => {
    const client = await connect(gatewayStub())
    const out = await client.listResources()
    expect(out.resources.map((r) => r.uri)).toEqual([DOCS_SOURCES_URI])
    // resources/list is read before any tool is called, so it is the FIRST place the pk-subset
    // caveat can land — and dropping descriptionFor here is invisible to every tools/list
    // assertion above.
    expect(out.resources[0].description).toContain('documents-only subset')
  })

  it('reads docs://sources through the gateway, not around it', async () => {
    const calls: any[] = []
    const client = await connect(gatewayStub(calls))
    const out = await client.readResource({ uri: DOCS_SOURCES_URI })
    expect(calls[0].tool).toBe('docs.sources')
    expect(calls[0].identity).toEqual(MCP_PRINCIPAL)
    expect(out.contents[0].mimeType).toBe('application/json')
    expect((out.contents[0] as { text: string }).text).toBe(JSON.stringify({ hits: [] }))
  })

  // The previous test only proved that this read **went through** the gateway, not what lands in
  // the body — so changing the body to `result.data.sources ?? result.data` once passed all green:
  // that line put the original defect back in unchanged. docs://sources is the first surface a
  // client reads at startup, and the worst failure mode §6.1 names is exactly "not configured"
  // being read as "no documentation". So the body has to be the whole DocsSourcesResult envelope,
  // with degraded inside it.
  it('puts the whole sources envelope in the body — an unconfigured axis still carries degraded', async () => {
    const degraded = [{ source: '*', reason: 'no docs source configured' }]
    const unconfigured = {
      list: () => [
        {
          name: 'docs.sources',
          axis: 'docs',
          kind: 'read',
          action: 'docs.sources',
          title: 'List docs sources',
        },
      ],
      invoke: async () => ({
        tool: 'docs.sources',
        outcome: 'ok',
        data: { sources: [], degraded },
      }),
    }
    const client = await connect(unconfigured)
    const out = await client.readResource({ uri: DOCS_SOURCES_URI })
    const body = JSON.parse((out.contents[0] as { text: string }).text)
    expect(body.degraded).toEqual(degraded)
    expect(body.sources).toEqual([])
  })

  it('refuses an unknown resource uri', async () => {
    const client = await connect(gatewayStub())
    await expect(client.readResource({ uri: 'docs://nope' })).rejects.toThrow(/unknown resource/)
  })

  it('surfaces a tool failure as isError, not as a dropped result', async () => {
    const failing = {
      list: () => [],
      invoke: async () => {
        throw new Error('index unreadable')
      },
    }
    const client = await connect(failing)
    const out = await client.callTool({ name: 'kb.search', arguments: { q: 'sepa' } })
    expect(out.isError).toBe(true)
    expect(JSON.stringify(out.content)).toContain('index unreadable')
  })

  it('surfaces a failed resource read as a visible error, not an empty source list', async () => {
    const failing = {
      list: () => [],
      invoke: async () => {
        throw new Error('index body over budget')
      },
    }
    const client = await connect(failing)
    await expect(client.readResource({ uri: DOCS_SOURCES_URI })).rejects.toThrow(
      /index body over budget/,
    )
  })

  it('honours an injected principal, so real identity is one argument away', async () => {
    const calls: any[] = []
    const server = buildMcpServer(gatewayStub(calls) as unknown as ToolGatewayService, {
      username: 'lorin',
      role: 'engineer',
    })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'spec-client', version: '0.0.0' })
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
    open.push(client, server)
    await client.callTool({ name: 'kb.search', arguments: { q: 'sepa' } })
    expect(calls[0].identity.username).toBe('lorin')
    // WP-41.40 D3: a person's own identity on the MCP lane is still an agent acting for them.
    expect(calls[0].identity.via).toBe('agent')
  })
})

// HUMAN RULING 2026-08-04. `buildMcpServer` used to map `gateway.list()` one-for-one, which put the
// four bounded-write relays — each carrying the permissive `{properties:{}}` fallback schema — in
// front of a model that would then guess their arguments. Governance never leaked (the white-list
// and the audit are inside `invoke`), but a server named `knowledge` should be what its name says.
// The filter lives HERE, in the one place that builds the server, and not in the controller: a
// second filter downstream would be a second truth about what this server exposes.
describe('the axis filter', () => {
  it('exposes the knowledge axes and nothing else', async () => {
    const client = await connect(gatewayStub())
    const names = (await client.listTools()).tools.map((t) => t.name)
    expect(names).toEqual(['kb.search', 'docs.route', 'docs.sources', 'prompt.read'])
    // Named individually as well as by the list above: this is the assertion that has to redden
    // when someone deletes the filter, and an equality on a 4-element array is easy to "fix" by
    // pasting in the new output.
    expect(names).not.toContain('erpnext.relay.create')
    expect(names).not.toContain('gitlab.mr.comment')
    // Not only the writes: `erpnext.relay.read` is a READ on a non-knowledge axis and is equally
    // out, which is what makes this an axis filter rather than a kind filter.
    expect(names).not.toContain('erpnext.relay.read')
  })

  it('filters by axis, not by tool name — a new erpnext read is out without anyone editing a list', async () => {
    const gateway = {
      list: () => [
        {
          name: 'erpnext.invoice.read',
          axis: 'erpnext',
          kind: 'read',
          action: 'invoice.read',
          title: 'Read an invoice',
        },
      ],
      invoke: async () => ({ tool: 'x', outcome: 'ok', data: null }),
    }
    const client = await connect(gateway)
    expect((await client.listTools()).tools).toEqual([])
  })

  // Hiding a tool is not blocking it: `tools/call` takes a NAME, and a client that learned the name
  // anywhere else (an older tools/list, a log line, a guess) would otherwise still reach the write.
  it('refuses a filtered-out tool at tools/call, and never enters the gateway envelope', async () => {
    const calls: any[] = []
    const client = await connect(gatewayStub(calls))
    const out = await client.callTool({
      name: 'erpnext.relay.create',
      arguments: { subject: 'x' },
    })
    expect(out.isError).toBe(true)
    expect(JSON.stringify(out.content)).toContain('not exposed over MCP')
    expect(calls).toEqual([])
  })

  it('still lets an unknown tool name reach the gateway, which refuses and audits it', async () => {
    const calls: any[] = []
    const client = await connect(gatewayStub(calls))
    await client.callTool({ name: 'no.such.tool', arguments: {} })
    // Unknown ≠ filtered: the gateway owns the "tool not available" answer and the denied audit
    // record, and short-circuiting here would take that record away.
    expect(calls[0].tool).toBe('no.such.tool')
  })

  it('admits prompt.read with a real schema, not the permissive placeholder', async () => {
    const client = await connect(gatewayStub())
    const prompt = (await client.listTools()).tools.find((t) => t.name === 'prompt.read')!
    expect(prompt.inputSchema.required).toEqual(['entry_point'])
    const props = prompt.inputSchema.properties as Record<string, { enum?: string[] }>
    expect(props.locale.enum).toEqual(['en', 'zh', 'de'])
  })
})

// Task 11 left `resources/list` advertising `docs://sources` unconditionally. A client reads that
// list at startup and before anything else, so advertising a resource whose backing tool is not
// registered promises documentation that cannot be fetched — and the failure surfaces later, on a
// read, where it is easy to read as "the docs are broken" rather than "the axis is not wired".
describe('the docs://sources resource guard', () => {
  it('does not advertise the resource when the backing tool is not registered', async () => {
    const noDocs = {
      list: () => [
        { name: 'kb.search', axis: 'kb', kind: 'read', action: 'kb.search', title: 'Search' },
      ],
      invoke: async () => ({ tool: 'kb.search', outcome: 'ok', data: null }),
    }
    const client = await connect(noDocs)
    expect((await client.listResources()).resources).toEqual([])
  })
})

// Task 11 minor: `MCP_PRINCIPAL` was a mutable module-level export while the schemas beside it were
// structuredClone'd per call. It is the identity every MCP call runs under (design §6) — one
// `MCP_PRINCIPAL.username = ...` anywhere in the process would re-attribute every audit record the
// endpoint writes, and nothing would report it.
describe('MCP_PRINCIPAL', () => {
  it('cannot be re-pointed at another identity at runtime', () => {
    expect(Object.isFrozen(MCP_PRINCIPAL)).toBe(true)
    expect(() => {
      ;(MCP_PRINCIPAL as { username: string }).username = 'root'
    }).toThrow(TypeError)
    expect(MCP_PRINCIPAL.username).toBe('mcp-service')
    expect(MCP_PRINCIPAL.via).toBe('agent')
  })
})

// Review fix: the argument above was made for MCP_PRINCIPAL and then not applied three lines later.
// `ReadonlySet<ToolAxis>` is a compile-time claim only — `(MCP_TOOL_AXES as Set<string>).add(
// 'erpnext')` was MEASURED succeeding, after which the four bounded-write relays (erpnext.relay
// .create/advance, erpnext.thread.post, gitlab.mr.comment) are both listed AND callable, because the
// tools/list filter and the tools/call refusal read this same object. `Object.freeze` on a Set does
// not help: a Set's data lives in internal slots, so a frozen Set still accepts `.add()`.
//
// REVIEW FIX F3: the previous version of this test asserted that `push` and index assignment throw —
// both of which a frozen SET also does (`push` is `undefined` there, so calling it is a TypeError
// too). It therefore PASSED against the exact vacuous `Object.freeze(new Set([...]))` the shipped
// code was written to reject, and was killed only by an incidental `MCP_TOOL_AXES.join(', ')` in an
// error-message string — a cosmetic coupling, not the claim.
//
// So the assertion is no longer about which mutator throws. It is the only thing that matters: after
// every mutator any candidate implementation might have, **`isExposedAxis` still refuses the write
// axis**. On the frozen Set, `.add('erpnext')` succeeds silently and that becomes false.
describe('MCP_TOOL_AXES', () => {
  // Every cast goes through `unknown` on purpose: these are ill-typed probes, and a test that only
  // compiled against the ARRAY could not be run against the frozen-Set candidate at all — which is
  // how a container swap would slip past a suite that looks like it covers this.
  const asArray = () => MCP_TOOL_AXES as unknown as ToolAxis[]
  const asSet = () => MCP_TOOL_AXES as unknown as Set<string>
  const attacks: [string, () => void][] = [
    ['push', () => void asArray().push?.('erpnext')],
    ['index assignment', () => void (asArray()[0] = 'erpnext')],
    ['Set.add', () => void asSet().add?.('erpnext')],
    ['splice', () => void asArray().splice?.(0, 0, 'erpnext')],
    ['Object.assign', () => void Object.assign(MCP_TOOL_AXES, { 3: 'erpnext', length: 4 })],
  ]

  it.each(attacks)('refuses a write axis added at runtime by %s', (name, attack) => {
    try {
      attack()
    } catch {
      // Whether the mutator throws is an implementation detail of the container. Whether it took
      // effect is not.
    }
    expect({ name, erpnext: isExposedAxis('erpnext'), kb: isExposedAxis('kb') }).toEqual({
      name,
      erpnext: false,
      kb: true,
    })
  })

  it('still holds exactly the three knowledge axes afterwards', () => {
    expect([...MCP_TOOL_AXES]).toEqual(['kb', 'docs', 'prompt'])
    expect(Object.isFrozen(MCP_TOOL_AXES)).toBe(true)
  })
})

// Task 11 minor: `(err as Error).message` is a cast, not a check. A throw of anything that is not an
// Error — a string, a rejected non-Error value, an object from a library — yielded the literal text
// "undefined", which is the failure arriving EMPTY at the one place design §6.1 says it must not.
describe('a failure that is not an Error', () => {
  const failWith = (thrown: unknown) => ({
    list: () => [
      { name: 'kb.search', axis: 'kb', kind: 'read', action: 'kb.search', title: 'Search' },
    ],
    invoke: async () => {
      throw thrown
    },
  })

  it('still says what happened when a string is thrown', async () => {
    const client = await connect(failWith('pgvector connection refused'))
    const out = await client.callTool({ name: 'kb.search', arguments: { q: 'sepa' } })
    expect(out.isError).toBe(true)
    const text = JSON.stringify(out.content)
    expect(text).toContain('pgvector connection refused')
    expect(text).not.toContain('undefined')
  })

  it('still says what happened when a bare object is thrown', async () => {
    const client = await connect(failWith({ code: 'ECONNREFUSED' }))
    const out = await client.callTool({ name: 'kb.search', arguments: { q: 'sepa' } })
    expect(JSON.stringify(out.content)).toContain('ECONNREFUSED')
  })
})

// Task 11 carry-over (requirement C): two MCP clients talking to this backend at the same time were
// indistinguishable in the audit trail — same principal, no correlation id, nothing to separate the
// harness Pod's calls from a developer's editor. The transport layer is the only layer that knows
// which session a call arrived on, so it is the only layer that can supply it.
describe('session identity in the audit trail', () => {
  it('stamps the session on every call as the audit runId', async () => {
    const calls: any[] = []
    const client = await connect(gatewayStub(calls), () => 'abc-123')
    await client.callTool({ name: 'kb.search', arguments: { q: 'sepa' } })
    await client.readResource({ uri: DOCS_SOURCES_URI })
    expect(calls.map((c) => c.runId)).toEqual(['mcp:abc-123', 'mcp:abc-123'])
  })

  it('gives two concurrent sessions different runIds', async () => {
    const a: any[] = []
    const b: any[] = []
    const clientA = await connect(gatewayStub(a), () => 'session-a')
    const clientB = await connect(gatewayStub(b), () => 'session-b')
    await clientA.callTool({ name: 'kb.search', arguments: { q: 'sepa' } })
    await clientB.callTool({ name: 'kb.search', arguments: { q: 'sepa' } })
    expect(a[0].runId).toBe('mcp:session-a')
    expect(b[0].runId).toBe('mcp:session-b')
  })

  // The id is read at CALL time, not at build time: the SDK only assigns it while handling
  // `initialize`, which happens after the server is constructed and connected.
  it('reads the session id per call, so a late-assigned id still lands', async () => {
    const calls: any[] = []
    // Starts unset on purpose: this is the pre-initialize window, where the SDK has not minted an
    // id yet and the audit record has to say so rather than invent one.
    let id: string | undefined = undefined
    const client = await connect(gatewayStub(calls), () => id)
    await client.callTool({ name: 'kb.search', arguments: { q: 'sepa' } })
    id = 'assigned-later'
    await client.callTool({ name: 'kb.search', arguments: { q: 'sepa' } })
    expect(calls.map((c) => c.runId)).toEqual([undefined, 'mcp:assigned-later'])
  })
})

// Requirement F. Task 5 measured three kb.search inputs that produce `{hits: 0}` with NO `degraded`
// field — a caller/protocol bug wearing the exact shape of a trustworthy "the knowledge base does
// not say". The toolset edge for kb lives in core/kb; this is the edge THIS transport owns, and it
// validates against the very schema the client was handed in tools/list.
describe('argument validation at the tool boundary', () => {
  it('refuses a kb.search with no query instead of running a blank one', async () => {
    const calls: any[] = []
    const client = await connect(gatewayStub(calls))
    const out = await client.callTool({ name: 'kb.search', arguments: {} })
    expect(out.isError).toBe(true)
    expect((out.content as { text: string }[])[0].text).toContain('"q" is required')
    expect(calls).toEqual([])
  })

  it('refuses limit <= 0, which the store answers with an empty hit list', async () => {
    const calls: any[] = []
    const client = await connect(gatewayStub(calls))
    const out = await client.callTool({ name: 'kb.search', arguments: { q: 'sepa', limit: 0 } })
    expect(out.isError).toBe(true)
    expect((out.content as { text: string }[])[0].text).toContain('"limit" must be >= 1')
    expect(calls).toEqual([])
  })

  // The CALL SITE of the blank check, not the validator: `validateToolInput` returning the right
  // strings is worth nothing if this handler never consults it for these inputs. Measured before the
  // fix, right here over a real handshake: `isError=false`, the gateway invoked, `{"hits":[]}` back
  // — a caller bug wearing the costume of "the KB has nothing on this".
  it.each([
    ['kb.search', { q: '' }, '"q" must not be blank'],
    ['kb.search', { q: '   ' }, '"q" must not be blank'],
    ['prompt.read', { entry_point: '' }, '"entry_point" must not be blank'],
    ['docs.route', { task: 'commit', repo: ' ' }, '"repo" must not be blank'],
  ])(
    'refuses a blank %s argument before it becomes an empty answer (%j)',
    async (tool, args, expected) => {
      const calls: any[] = []
      const client = await connect(gatewayStub(calls))
      const out = await client.callTool({ name: tool, arguments: args })
      expect(out.isError).toBe(true)
      expect((out.content as { text: string }[])[0].text).toContain(expected)
      expect(calls).toEqual([])
    },
  )

  // The high end of `limit`. One of the two values an unauthenticated caller controls into a cache
  // with no cap, no TTL and no eviction; measured passing validation before the bound existed.
  it('refuses a limit above the declared maximum', async () => {
    const calls: any[] = []
    const client = await connect(gatewayStub(calls))
    const out = await client.callTool({
      name: 'kb.search',
      arguments: { q: 'sepa', limit: Number.MAX_SAFE_INTEGER },
    })
    expect(out.isError).toBe(true)
    expect((out.content as { text: string }[])[0].text).toContain(
      `"limit" must be <= ${MAX_SEARCH_LIMIT}`,
    )
    expect(calls).toEqual([])
  })

  it('refuses a docs.route task outside the closed enum', async () => {
    const calls: any[] = []
    const client = await connect(gatewayStub(calls))
    const out = await client.callTool({
      name: 'docs.route',
      arguments: { task: 'vibes', repo: 'workbench-demo/ai-workbench' },
    })
    expect(out.isError).toBe(true)
    expect(calls).toEqual([])
  })

  it('lets a valid call through untouched', async () => {
    const calls: any[] = []
    const client = await connect(gatewayStub(calls))
    const out = await client.callTool({ name: 'kb.search', arguments: { q: 'sepa', limit: 3 } })
    expect(out.isError).toBeFalsy()
    expect(calls[0].input).toEqual({ q: 'sepa', limit: 3 })
    // The maximum itself is a legal call, so the new bound cannot be green by refusing everything.
    const edge = await connect(gatewayStub([]))
    const ok = await edge.callTool({
      name: 'kb.search',
      arguments: { q: 'sepa', limit: MAX_SEARCH_LIMIT },
    })
    expect(ok.isError).toBeFalsy()
  })
})

// REVIEW FIX. `messageOf`'s own comment said the literal text "undefined" is the failure arriving
// EMPTY at the one place design §6.1 says it must not — and the helper it introduced emitted exactly
// that. Measured at a real client, through this handler, before the rewrite:
//
//   throw undefined  -> "kb.search failed: undefined"   (reachable: `Promise.reject()`, no argument)
//   throw null       -> "kb.search failed: null"
//   new Error('')    -> "kb.search failed: {}"
//   throw ''         -> "kb.search failed: \"\""
//   throw '   '      -> "kb.search failed:    "
//   throw 7n         -> "kb.search failed: an error with no readable message"
//
// Driven through the transport rather than against the helper (which is private, and rightly so):
// what has to be true is what the CLIENT reads. The corpus is every shape the try/catch can receive
// that is not an ordinary Error with a message — a list of one would have missed five of these.
describe('a thrown value that is not an Error still arrives readable', () => {
  function throwing(value: unknown) {
    return {
      list: () => [],
      invoke: async () => {
        throw value
      },
    }
  }

  const nameless = new Error('anonymous')
  nameless.name = ''
  // Message AND name both gone — the only input that reaches the `|| 'Error'` fallback, which would
  // otherwise be a branch with no coverage in the very helper this fix exists to make total.
  const anonymous = new Error('')
  anonymous.name = ''

  it.each([
    ['undefined', undefined, 'an error with no readable message'],
    ['null', null, 'an error with no readable message'],
    ['an Error with an empty message', new Error(''), 'Error thrown with no message'],
    ['an Error whose name was blanked', nameless, 'anonymous'],
    ['an Error with neither name nor message', anonymous, 'Error thrown with no message'],
    ['a TypeError with an empty message', new TypeError(''), 'TypeError thrown with no message'],
    ['an empty string', '', 'an error with no readable message'],
    ['a whitespace string', '   ', 'an error with no readable message'],
    ['a plain string', 'index unreadable', 'index unreadable'],
    ['a bigint', 7n, '7'],
    ['a symbol', Symbol('boom'), 'Symbol(boom)'],
    ['a bare object', {}, 'an error with no readable message'],
    ['an object with fields', { code: 502 }, '{"code":502}'],
    ['a number', 0, '0'],
    ['a boolean', false, 'false'],
  ])('reports %s as something the caller can act on', async (_label, thrown, expected) => {
    const client = await connect(throwing(thrown))
    const out = await client.callTool({ name: 'kb.search', arguments: { q: 'sepa' } })
    expect(out.isError).toBe(true)
    expect((out.content as { text: string }[])[0].text).toBe(`kb.search failed: ${expected}`)
  })

  // The values that cannot be serialised at all: a circular structure, a `toString` that throws.
  // Still not allowed to be silence — and asserted as the sentence, not as "not undefined", so a
  // helper that answered '' would not pass.
  it.each([
    [
      'a circular structure',
      (() => {
        const o: Record<string, unknown> = {}
        o.self = o
        return o
      })(),
    ],
    [
      'an object whose toString throws',
      {
        toString() {
          throw new Error('nope')
        },
      },
    ],
  ])('reports %s as an explicit "no readable message"', async (_label, thrown) => {
    const client = await connect(throwing(thrown))
    const out = await client.callTool({ name: 'kb.search', arguments: { q: 'sepa' } })
    expect((out.content as { text: string }[])[0].text).toBe(
      'kb.search failed: an error with no readable message',
    )
  })

  // The property the corpus above is a sample of, stated once: whatever is thrown, the text after
  // `failed: ` is non-empty and is not a stringified nothing. This is the assertion that reddens for
  // a shape nobody thought to add a row for.
  it.each([undefined, null, '', '   ', {}, 7n, new Error(''), Symbol('x'), () => 1])(
    'never lets the failure text be empty or the word "undefined" (%p)',
    async (thrown) => {
      const client = await connect(throwing(thrown))
      const out = await client.callTool({ name: 'kb.search', arguments: { q: 'sepa' } })
      const text = (out.content as { text: string }[])[0].text
      const detail = text.replace(/^kb\.search failed: /, '')
      expect(detail.trim()).not.toBe('')
      expect(['undefined', 'null', '{}', '""']).not.toContain(detail)
    },
  )
})

// Requirement G. `degraded` is the whole point of this plan — it is what stops an unattended harness
// from reading "I could not look" as "there is nothing to find" (design §6.1) — and until now it had
// ZERO end-to-end coverage. `kb-toolset.ts` passes the SearchResult through structurally, so it does
// arrive; nothing was watching. These run the REAL ToolGatewayService (real governance envelope,
// real audit store, real kbToolset) behind a real MCP handshake, so what is asserted is what a
// client actually receives.
describe('degraded survives the whole transport', () => {
  const searchResult = (degraded?: { reason: DegradedReason }) => ({
    query: 'sepa',
    asOf: '2026-08-04T00:00:00.000Z',
    indexVersion: 7,
    hits: [],
    ...(degraded ? { degraded } : {}),
  })

  function realGateway(result: unknown, seen: unknown[] = []) {
    const audit = new AuditStore()
    const gov = new GovernanceService(audit)
    const search = {
      search: async (q: string, username: string, limit?: number) => {
        seen.push({ q, username, limit })
        return result
      },
    }
    const read = { getDocument: async () => null, resolveCitation: async () => null }
    const gateway = new ToolGatewayService(
      gov,
      audit,
      new SecretStore(),
      kbToolset(search as never, read as never),
    )
    gateway.onModuleInit()
    return { gateway, audit }
  }

  // The order of DEGRADED_REASONS is itself the contract (kb-shape.ts holds it once, worstDegraded
  // reads it) — so every member is driven through, not just a convenient one.
  it.each([...DEGRADED_REASONS])('carries %s into the tool result', async (reason) => {
    const { gateway } = realGateway(searchResult({ reason }))
    const client = await connect(gateway)
    const out = await client.callTool({ name: 'kb.search', arguments: { q: 'sepa' } })
    const body = JSON.parse((out.content as { text: string }[])[0].text)
    expect(body.degraded).toEqual({ reason })
    expect(body.hits).toEqual([])
  })

  // The negative half. `degraded` absent means "this silence is trustworthy", so a transport that
  // invented the field would be as harmful as one that dropped it.
  it('does not invent a degraded field on a healthy search', async () => {
    const { gateway } = realGateway(searchResult())
    const client = await connect(gateway)
    const out = await client.callTool({ name: 'kb.search', arguments: { q: 'sepa' } })
    const body = JSON.parse((out.content as { text: string }[])[0].text)
    expect(body).not.toHaveProperty('degraded')
    expect(body.indexVersion).toBe(7)
  })

  // Requirement C at the far end: the session id has to be readable in the audit table, not merely
  // handed to a stub.
  it('audits the call under the session that made it', async () => {
    const { gateway, audit } = realGateway(searchResult())
    const client = await connect(gateway, () => 'sess-77')
    await client.callTool({ name: 'kb.search', arguments: { q: 'sepa' } })
    const entries = audit.list().filter((e) => e.target === 'kb.search')
    expect(entries).toHaveLength(1)
    expect(entries[0].runId).toBe('mcp:sess-77')
    expect(entries[0].actor).toBe('mcp-service')
  })

  it('passes the MCP principal down as the KB username — the §6 seam, end to end', async () => {
    const seen: any[] = []
    const { gateway } = realGateway(searchResult(), seen)
    const client = await connect(gateway)
    await client.callTool({ name: 'kb.search', arguments: { q: 'sepa', limit: 3 } })
    expect(seen[0]).toEqual({ q: 'sepa', username: 'mcp-service', limit: 3 })
  })
})

// Requirement H. Task 10 bounded docs.route and signals the cut with `truncated: {returned, total}`
// rather than slicing silently. The decision NOT to declare an outputSchema is settled (no tool in
// this repo declares one, and the MCP spec ties outputSchema to structuredContent, which this
// factory does not emit) — which makes the JSON body the ONLY carrier of that signal, so it is
// worth one assertion that the body still carries it.
describe('docs.route truncation reaches the client', () => {
  it('keeps the truncated envelope in the tool result', async () => {
    const truncated = { returned: 10, total: 200 }
    const gateway = {
      list: () => [
        { name: 'docs.route', axis: 'docs', kind: 'read', action: 'docs.route', title: 'Route' },
      ],
      invoke: async () => ({
        tool: 'docs.route',
        outcome: 'ok',
        data: { hits: [], matched: true, sha: {}, truncated },
      }),
    }
    const client = await connect(gateway)
    const out = await client.callTool({
      name: 'docs.route',
      arguments: { task: 'commit', repo: 'workbench-demo/ai-workbench' },
    })
    expect(JSON.parse((out.content as { text: string }[])[0].text).truncated).toEqual(truncated)
  })
})

// UC-HARN-11's third scenario, at the transport that spends the money. Under mocks every retrieval
// was free; against the real index each reranked search costs a model call, and an agent that loops
// runs them by the hundred. The budget is per ATTEMPT rather than per session because an attempt is
// the unit of work that can loop — sessions come and go underneath it, and a per-session budget
// resets exactly when the looping agent reconnects.
describe('the attempt budget (UC-HARN-11)', () => {
  const HOUR = 3_600_000

  // A `SearchResult` as `kb.search` returns one. `reranked` is the field the whole budget reads, and
  // it reports EXPENDITURE, not success: a cache hit is `false`, and a reranker that threw is `true`
  // because the call was still spent.
  const aSearchResult = {
    query: 'sepa',
    asOf: '2026-08-04T00:00:00.000Z',
    indexVersion: 7,
    hits: [],
    reranked: true,
  }

  // `jest.fn` rather than the push-into-an-array double the rest of the file uses, because one case
  // below asserts on the ARGUMENTS of the call (`runId`), not only on its effect.
  function gatewayReturning(fields: Record<string, unknown>) {
    return {
      list: gatewayStub().list,
      invoke: jest.fn(async () => ({
        tool: 'kb.search',
        outcome: 'ok',
        data: { ...aSearchResult, ...fields },
      })),
    }
  }

  // Deliberately returns the PROMISE rather than an awaited client: every case drives it through
  // `callKbSearch`, which awaits it, so a test reads as "build a server for attempt 77, call it
  // twice" without an await on the construction line.
  function buildAttemptServer(
    gateway: unknown,
    attemptId: string,
    ledger: AttemptLedger,
  ): Promise<Client> {
    return connectAs(gateway, { kind: 'agent', attemptId, ledger })
  }

  function callKbSearch(server: Promise<Client>) {
    return server.then((client) => client.callTool({ name: 'kb.search', arguments: { q: 'sepa' } }))
  }

  // FIX ROUND 1: this used to run against `AttemptLedger(10, 2)` and assert that two follow-up
  // charges both read `ok` — which they do whether or not the search charged anything, since the
  // first ten charges of a soft line of ten are `ok` either way. The headline test of the whole task
  // could not fail. A soft line of ONE makes the probe discriminating: it is the attempt's second
  // charge, and therefore over the line, only if the search above really was its first.
  it('charges one reranked search against the attempt', async () => {
    const ledger = new AttemptLedger(1, 3)
    const server = buildAttemptServer(gatewayReturning({ reranked: true }), '77', ledger)
    await callKbSearch(server)
    expect(ledger.charge('77')).toBe('over-soft')
  })

  // A cache hit ran no rerank. Charging it would put an entry in the ledger for something that
  // cost nothing, which makes the total mean less rather than more.
  it('charges nothing for a search served from the cache', async () => {
    const ledger = new AttemptLedger(1, 2)
    const server = buildAttemptServer(gatewayReturning({ reranked: false }), '77', ledger)
    await callKbSearch(server)
    // The budget is untouched, so the first charge after it is still the attempt's first.
    expect(ledger.charge('77')).toBe('ok')
  })

  // A tool that is not `kb.search` has no `reranked` field at all — the gateway types `data` as
  // `unknown` — and the absence must read as "spent nothing", not as a charge on a truthiness test
  // that never had a value to test.
  it('charges nothing for a tool that has no reranked field', async () => {
    const ledger = new AttemptLedger(1, 2)
    const noSuchField = {
      list: gatewayStub().list,
      invoke: jest.fn(async () => ({ tool: 'prompt.read', outcome: 'ok', data: { body: 'text' } })),
    }
    const client = await connectAs(noSuchField, {
      kind: 'agent',
      attemptId: '77',
      ledger,
    })
    await client.callTool({ name: 'prompt.read', arguments: { entry_point: 'commit' } })
    expect(ledger.charge('77')).toBe('ok')
  })

  // The soft line is information, exactly as it is for the sweep: a guessed number that is too
  // low must not fail an attempt that would otherwise have succeeded.
  it('still serves the call that crossed the soft line', async () => {
    const ledger = new AttemptLedger(1, 3)
    const server = buildAttemptServer(gatewayReturning({ reranked: true }), '77', ledger)
    await callKbSearch(server)
    await expect(callKbSearch(server)).resolves.toBeDefined()
  })

  // The hard line refuses, and refuses ONE CALL LATE: the call that crosses it has already run by
  // the time its cost is known, so what it does is arm the refusal for the calls after it. That
  // overshoot of one search is the price of charging after the call instead of before it — the
  // alternative charges cache hits, and a ledger that counts calls costing nothing is worth less
  // than no ledger.
  it('refuses once the attempt is past the hard multiple', async () => {
    const ledger = new AttemptLedger(1, 1)
    const server = buildAttemptServer(gatewayReturning({ reranked: true }), '77', ledger)
    await callKbSearch(server)
    await callKbSearch(server)
    await expect(callKbSearch(server)).rejects.toThrow(/budget/i)
  })

  // The refusal is a rolling window, not a latch. Stated as its own case because the failure it
  // guards against is silent: an attempt sealed by a burst it has since paid off in wall-clock time
  // would keep being refused with nothing in the logs to say why, for as long as the process lives.
  it('serves the attempt again once the spent hour has rolled out of the window', async () => {
    let clock = 0
    const ledger = new AttemptLedger(1, 1, 64, () => clock)
    const server = buildAttemptServer(gatewayReturning({ reranked: true }), '77', ledger)
    await callKbSearch(server)
    await callKbSearch(server)
    await expect(callKbSearch(server)).rejects.toThrow(/budget/i)

    clock = HOUR + 1
    await expect(callKbSearch(server)).resolves.toBeDefined()
  })

  // Two attempts are two budgets in one ledger. A shared one would refuse the second attempt because
  // the first had been busy, which is the failure the attempt id exists to prevent.
  it('does not let one attempt spend another attempt budget', async () => {
    const ledger = new AttemptLedger(1, 1)
    const first = buildAttemptServer(gatewayReturning({ reranked: true }), '77', ledger)
    const second = buildAttemptServer(gatewayReturning({ reranked: true }), '88', ledger)
    await callKbSearch(first)
    await callKbSearch(first)
    await expect(callKbSearch(second)).resolves.toBeDefined()
  })

  // An editor session has no attempt and no ledger, and nothing on that route may start behaving as
  // though it had one: `/api/mcp` is a developer's editor, and a budget it never opted into would
  // stop a search mid-afternoon for a reason the developer cannot see.
  it('charges nothing on the editor route', async () => {
    const gateway = gatewayReturning({ reranked: true })
    const client = await connect(gateway, () => 'abc-123')
    await client.callTool({ name: 'kb.search', arguments: { q: 'sepa' } })
    await client.callTool({ name: 'kb.search', arguments: { q: 'sepa' } })
    expect(gateway.invoke).toHaveBeenCalledTimes(2)
    expect(gateway.invoke).toHaveBeenCalledWith(expect.objectContaining({ runId: 'mcp:abc-123' }))
  })

  // What the gate lets through once it is armed, and what it does not — both were asserted only in a
  // comment until fix round 1, and a comment does not redden when the exemption list changes.
  //
  // Drives a real over-hard attempt first: `AttemptLedger(1, 1)` puts the second reranked search past
  // the hard ceiling, which is what arms the gate for everything after it.
  async function anOverHardAttempt(ledger: AttemptLedger): Promise<Client> {
    const client = await connectAs(gatewayReturning({ reranked: true }), {
      kind: 'agent',
      attemptId: '77',
      ledger,
    })
    await client.callTool({ name: 'kb.search', arguments: { q: 'sepa' } })
    await client.callTool({ name: 'kb.search', arguments: { q: 'sepa' } })
    return client
  }

  it('refuses a tool that is not exempt once the attempt is over its hard ceiling', async () => {
    const client = await anOverHardAttempt(new AttemptLedger(1, 1))
    await expect(
      client.callTool({
        name: 'docs.route',
        arguments: { task: DOC_TASKS[0], repo: 'workbench-demo/x' },
      }),
    ).rejects.toThrow(/budget/i)
  })

  // The budget stops an attempt paying for more reranks; it does not strand what the attempt has
  // already bought. `kb.read` expands a citation a search hit already returned and runs no reranker,
  // so refusing it would make an attempt fail holding results it had paid for.
  it('still serves kb.read once the attempt is over its hard ceiling', async () => {
    const client = await anOverHardAttempt(new AttemptLedger(1, 1))
    await expect(
      client.callTool({ name: 'kb.read', arguments: { documentId: 'doc-1' } }),
    ).resolves.toBeDefined()
  })

  // `resources/read` is outside the gate for the same reason the exemption list exists: it runs no
  // rerank, so serving it costs nothing the budget is there to protect.
  it('still serves resources/read once the attempt is over its hard ceiling', async () => {
    const client = await anOverHardAttempt(new AttemptLedger(1, 1))
    await expect(client.readResource({ uri: DOCS_SOURCES_URI })).resolves.toBeDefined()
  })

  it('correlates the audit trail by attempt rather than by session', async () => {
    const gateway = gatewayReturning({ reranked: true })
    await callKbSearch(buildAttemptServer(gateway, '77', new AttemptLedger(10, 2)))
    expect(gateway.invoke).toHaveBeenCalledWith(expect.objectContaining({ runId: 'attempt:77' }))
  })
})

// The crossing WP-40.5 needs. The kind is fixed at BUILD time from the owner the session was opened
// under, which is the only trustworthy copy of it: `?attempt=` is client-supplied text on an
// unauthenticated endpoint, so anything re-read per request is whatever the query string of the
// moment happened to say.
describe('the declared caller kind', () => {
  it('stamps the editor front end on every call of an editor session', async () => {
    const calls: any[] = []
    const client = await connectAs(gatewayStub(calls), { kind: 'editor' })
    await client.callTool({ name: 'kb.search', arguments: { q: 'sepa' } })
    expect(calls[0].callerKind).toBe('editor')
  })

  it('stamps the agent front end from the owner the session was opened under', async () => {
    const calls: any[] = []
    const client = await connectAs(gatewayStub(calls), {
      kind: 'agent',
      attemptId: '77',
      ledger: new AttemptLedger(10, 3),
    })
    await client.callTool({ name: 'kb.search', arguments: { q: 'sepa' } })
    expect(calls[0].callerKind).toBe('agent')
  })

  it('stamps the resource read too, so no route reaches the gateway without one', async () => {
    const calls: any[] = []
    const client = await connectAs(gatewayStub(calls), { kind: 'editor' })
    await client.readResource({ uri: DOCS_SOURCES_URI })
    expect(calls[0].callerKind).toBe('editor')
  })
})
