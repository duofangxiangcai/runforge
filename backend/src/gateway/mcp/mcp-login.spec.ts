import { INestApplication } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { AddressInfo } from 'node:net'
import { configureApp } from '../../bootstrap'
import type { Identity } from '../../core/governance/identity'
import type { ToolGatewayService } from '../tool-gateway.service'
import { McpBearerVerifier, type McpCaller } from './mcp-bearer'
import { loginRequired } from './mcp-login'
import { McpController } from './mcp.controller'
import { McpSessionRegistry } from './mcp-session.registry'

// WP-41.19 unit B: what needs a person on the developer lane, and what the Pod lane is refused.

const call = (name: string) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name } })

describe('loginRequired (pure)', () => {
  const off = { MCP_READS_REQUIRE_LOGIN: 'false' }
  const on = {}

  it('needs a person for the documentation agent tools only when MCP_DOCUMENT_REQUIRES_LOGIN is on', () => {
    const docOn = { MCP_DOCUMENT_REQUIRES_LOGIN: 'true' }
    expect(loginRequired(call('kb.document'), off)).toBe(false)
    expect(loginRequired(call('kb.document.feedback'), off)).toBe(false)
    expect(loginRequired(call('kb.document'), docOn)).toBe(true)
    expect(loginRequired(call('kb.document.feedback'), docOn)).toBe(true)
  })
  it('leaves reads and the handshake open when reads are opted out', () => {
    for (const name of ['kb.search', 'kb.read', 'docs.route', 'docs.read', 'docs.sources']) {
      expect(loginRequired(call(name), off)).toBe(false)
    }
    expect(loginRequired({ jsonrpc: '2.0', id: 1, method: 'initialize' }, off)).toBe(false)
    expect(loginRequired({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, off)).toBe(false)
  })
  it('needs a person for reads by default, but never for session.intent', () => {
    expect(loginRequired(call('kb.search'), on)).toBe(true)
    expect(loginRequired(call('docs.read'), on)).toBe(true)
    expect(loginRequired({ jsonrpc: '2.0', id: 1, method: 'resources/read' }, on)).toBe(true)
    expect(loginRequired(call('session.intent'), on)).toBe(false)
    expect(loginRequired({ jsonrpc: '2.0', id: 1, method: 'initialize' }, on)).toBe(false)
  })
  it('looks inside a batch, and only the exact value false as an opt-out', () => {
    expect(
      loginRequired([call('kb.search'), call('kb.document')], {
        MCP_READS_REQUIRE_LOGIN: 'false',
        MCP_DOCUMENT_REQUIRES_LOGIN: 'true',
      }),
    ).toBe(true)
    expect(loginRequired(call('kb.search'), { MCP_READS_REQUIRE_LOGIN: '0' })).toBe(true)
    expect(loginRequired(undefined, on)).toBe(false)
  })
})

const PERSON: Identity = { username: 'dev1@de.example.com', role: 'Developer', side: 'DE' }
const identify = async (authorization?: string): Promise<McpCaller> => {
  if (authorization === undefined) return { kind: 'none' }
  return authorization === 'Bearer good'
    ? { kind: 'person', identity: PERSON }
    : { kind: 'invalid' }
}

const TOOLS = ['kb.search', 'kb.document', 'kb.document.feedback', 'session.intent'].map(
  (name) => ({
    name,
    axis: 'kb',
    kind: 'read',
    action: name,
    title: name,
  }),
)

const savedHosts = process.env.MCP_ALLOWED_HOSTS
const savedFlag = process.env.MCP_READS_REQUIRE_LOGIN
const savedDocFlag = process.env.MCP_DOCUMENT_REQUIRES_LOGIN
let app: INestApplication
let base: string
const invoked: string[] = []

beforeAll(async () => {
  process.env.MCP_ALLOWED_HOSTS = '127.0.0.1:*'
  const gateway = {
    list: () => TOOLS,
    invoke: async (ctx: { tool: string }) => {
      invoked.push(ctx.tool)
      return { tool: ctx.tool, outcome: 'ok', data: {} }
    },
  } as unknown as ToolGatewayService
  const verifier = {
    identify,
    metadata: (origin: string) => ({ resource: `${origin}/api/mcp`, authorization_servers: [] }),
  } as unknown as McpBearerVerifier
  const moduleRef = await Test.createTestingModule({
    controllers: [McpController],
    providers: [
      { provide: McpSessionRegistry, useValue: new McpSessionRegistry(gateway) },
      { provide: McpBearerVerifier, useValue: verifier },
    ],
  }).compile()
  app = moduleRef.createNestApplication()
  configureApp(app)
  await app.listen(0)
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/mcp`
})

// Most cases are about kb.document, so reads start opted out; the read cases set it themselves.
beforeEach(() => {
  process.env.MCP_READS_REQUIRE_LOGIN = 'false'
})

afterEach(() => {
  delete process.env.MCP_READS_REQUIRE_LOGIN
  delete process.env.MCP_DOCUMENT_REQUIRES_LOGIN
  invoked.length = 0
})

afterAll(async () => {
  await app.close()
  if (savedHosts === undefined) delete process.env.MCP_ALLOWED_HOSTS
  else process.env.MCP_ALLOWED_HOSTS = savedHosts
  if (savedFlag !== undefined) process.env.MCP_READS_REQUIRE_LOGIN = savedFlag
  if (savedDocFlag !== undefined) process.env.MCP_DOCUMENT_REQUIRES_LOGIN = savedDocFlag
})

async function open(headers: Record<string, string>): Promise<Client> {
  const client = new Client({ name: 'spec-client', version: '0.0.0' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(base), { requestInit: { headers } }),
  )
  return client
}

async function rawCall(name: string, headers: Record<string, string> = {}) {
  return fetch(base, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(call(name)),
  })
}

describe('developer lane', () => {
  it('serves a tokenless kb.document while MCP_DOCUMENT_REQUIRES_LOGIN is off', async () => {
    const anon = await open({})
    await anon.callTool({ name: 'kb.document', arguments: { prompt: 'x' } })
    expect(invoked).toEqual(['kb.document'])
    await anon.close()
  })

  it('answers kb.document without a person 401 with the metadata pointer when the flag is on', async () => {
    process.env.MCP_DOCUMENT_REQUIRES_LOGIN = 'true'
    const res = await rawCall('kb.document')
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${base}/oauth-protected-resource"`,
    )
    expect(invoked).toEqual([])
  })

  it('lets a signed-in person call kb.document', async () => {
    const client = await open({ authorization: 'Bearer good' })
    await client.callTool({ name: 'kb.document', arguments: { prompt: 'x' } })
    expect(invoked).toEqual(['kb.document'])
    await client.close()
  })

  it('401s tokenless reads by default, and serves them when opted out', async () => {
    const anon = await open({})
    await anon.callTool({ name: 'kb.search', arguments: { q: 'x' } })
    expect(invoked).toEqual(['kb.search'])
    delete process.env.MCP_READS_REQUIRE_LOGIN
    expect((await rawCall('kb.search')).status).toBe(401)
    expect((await rawCall('kb.search', { authorization: 'Bearer good' })).status).not.toBe(401)
    await anon.close()
  })

  it('keeps session.intent open for an unsigned session even with the flag on', async () => {
    process.env.MCP_READS_REQUIRE_LOGIN = 'true'
    const anon = await open({})
    await anon.callTool({
      name: 'session.intent',
      arguments: { intent: 'exploring', project: 'p' },
    })
    expect(invoked).toEqual(['session.intent'])
    await anon.close()
  })
})

describe('Pod lane', () => {
  it('refuses the documentation agent tools whatever the flag says', async () => {
    for (const flag of [undefined, 'true']) {
      if (flag) process.env.MCP_DOCUMENT_REQUIRES_LOGIN = flag
      const client = new Client({ name: 'pod', version: '0.0.0' })
      await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/attempt?attempt=7`)))
      const names = (await client.listTools()).tools.map((t) => t.name)
      expect(names).not.toContain('kb.document')
      const res = await client.callTool({ name: 'kb.document', arguments: { prompt: 'x' } })
      expect(res.isError).toBe(true)
      await client.close()
    }
    expect(invoked).toEqual([])
  })

  it('neither lists nor serves the documentation agent tools, and keeps reads', async () => {
    const pod = await open({})
    // Re-open on the attempt route.
    await pod.close()
    const client = new Client({ name: 'pod', version: '0.0.0' })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/attempt?attempt=7`)))
    const names = (await client.listTools()).tools.map((t) => t.name)
    expect(names).toContain('kb.search')
    expect(names).not.toContain('kb.document')
    expect(names).not.toContain('kb.document.feedback')

    for (const name of ['kb.document', 'kb.document.feedback']) {
      const refused = await client.callTool({ name, arguments: { prompt: 'x' } })
      expect(refused.isError).toBe(true)
    }
    expect(invoked).toEqual([])
    await client.callTool({ name: 'kb.search', arguments: { q: 'x' } })
    expect(invoked).toEqual(['kb.search'])
    await client.close()
  })
})
