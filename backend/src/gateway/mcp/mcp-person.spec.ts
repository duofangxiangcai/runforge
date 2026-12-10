import { INestApplication } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { AddressInfo } from 'node:net'
import { configureApp } from '../../bootstrap'
import type { Identity } from '../../core/governance/identity'
import type { ToolGatewayService } from '../tool-gateway.service'
import { McpBearerVerifier, type McpCaller } from './mcp-bearer'
import { McpController } from './mcp.controller'
import { MCP_PRINCIPAL } from './mcp-server.factory'
import { McpSessionRegistry } from './mcp-session.registry'

// WP-41.19: the developer lane carries the person. Real controller, registry, MCP server and SDK
// client over a real socket; only the token check is stubbed (mcp-bearer.spec.ts covers it).

const PERSON: Identity = { username: 'dev1@de.example.com', role: 'Developer', side: 'DE' }
const identify = async (authorization?: string): Promise<McpCaller> => {
  if (authorization === undefined) return { kind: 'none' }
  return authorization === 'Bearer good'
    ? { kind: 'person', identity: PERSON }
    : { kind: 'invalid' }
}

const saved = process.env.MCP_ALLOWED_HOSTS
const savedReadsFlag = process.env.MCP_READS_REQUIRE_LOGIN
let app: INestApplication
let url: string
let calls: Array<{ identity: Identity }>

beforeAll(async () => {
  process.env.MCP_ALLOWED_HOSTS = '127.0.0.1:*'
  process.env.MCP_READS_REQUIRE_LOGIN = 'false' // tokenless cases below; sign-in is in mcp-login.spec.ts
  calls = []
  const gateway = {
    list: () => [
      { name: 'kb.search', axis: 'kb', kind: 'read', action: 'kb.search', title: 'Search' },
    ],
    invoke: async (ctx: { identity: Identity }) => {
      calls.push(ctx)
      return { tool: 'kb.search', outcome: 'ok', data: { hits: [] } }
    },
  } as unknown as ToolGatewayService
  const verifier = {
    identify,
    metadata: (origin: string) => ({
      resource: `${origin}/api/mcp`,
      authorization_servers: ['http://kc.example/realms/example'],
    }),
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
  url = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/mcp`
})

afterAll(async () => {
  await app.close()
  if (savedReadsFlag === undefined) delete process.env.MCP_READS_REQUIRE_LOGIN
  else process.env.MCP_READS_REQUIRE_LOGIN = savedReadsFlag
  if (saved === undefined) delete process.env.MCP_ALLOWED_HOSTS
  else process.env.MCP_ALLOWED_HOSTS = saved
})

async function callSearch(headers: Record<string, string>) {
  const client = new Client({ name: 'spec-client', version: '0.0.0' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }),
  )
  await client.callTool({ name: 'kb.search', arguments: { q: 'x' } })
  await client.close()
}

describe('the developer lane knows who calls', () => {
  beforeEach(() => {
    calls.length = 0
  })

  it('runs a signed-in session as the person, still marked as an agent acting for them', async () => {
    await callSearch({ authorization: 'Bearer good' })
    expect(calls[0].identity).toEqual({ ...PERSON, via: 'agent' })
  })

  it('keeps a session without a token on the service principal', async () => {
    await callSearch({})
    expect(calls[0].identity).toEqual(MCP_PRINCIPAL)
  })

  it('answers a bad token 401 and points at the protected-resource metadata', async () => {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: 'Bearer nope',
      },
      body: '{}',
    })
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${url}/oauth-protected-resource"`,
    )
    const meta = await (await fetch(`${url}/oauth-protected-resource`)).json()
    expect(meta).toMatchObject({
      resource: url,
      authorization_servers: ['http://kc.example/realms/example'],
    })
  })

  it('does not serve a session to a request with another token, or none', async () => {
    const init = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'spec-client', version: '0.0.0' },
      },
    }
    const base = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    }
    const opened = await fetch(url, {
      method: 'POST',
      headers: { ...base, authorization: 'Bearer good' },
      body: JSON.stringify(init),
    })
    const id = opened.headers.get('mcp-session-id') as string
    expect(id).toBeTruthy()
    const body = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    const anon = await fetch(url, {
      method: 'POST',
      headers: { ...base, 'mcp-session-id': id },
      body,
    })
    expect(anon.status).toBe(404)
    const owner = await fetch(url, {
      method: 'POST',
      headers: { ...base, 'mcp-session-id': id, authorization: 'Bearer good' },
      body,
    })
    expect(owner.status).toBe(200)
  })
})
