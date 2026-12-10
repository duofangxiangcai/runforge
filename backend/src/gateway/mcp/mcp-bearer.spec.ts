import { createSign, generateKeyPairSync } from 'node:crypto'
import type { AuthAccountStore } from '../../core/governance/auth-account.store'
import { loadMcpOAuthConfig, McpBearerVerifier } from './mcp-bearer'

const ISSUER = 'http://kc.example/realms/example'
const ENV = {
  OIDC_ENABLED: 'true',
  OIDC_ISSUER_URL: ISSUER,
  MCP_OAUTH_CLIENT_IDS: 'wb-mcp',
} as NodeJS.ProcessEnv

const PERSON = { username: 'dev1@de.example.com', role: 'Developer', side: 'DE' as const }
const findSsoIdentity = jest.fn(async (u: string) => (u === PERSON.username ? PERSON : null))
const accounts = { findSsoIdentity } as unknown as AuthAccountStore

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')

function newKey() {
  return generateKeyPairSync('rsa', { modulusLength: 2048 })
}

// Signs like the realm: header.payload.signature, RS256, `kid` naming the key.
function signWith(
  key: ReturnType<typeof newKey>,
  claims: Record<string, unknown>,
  opts: { iss?: string; exp?: number; alg?: string } = {},
) {
  const now = Math.floor(Date.now() / 1000)
  const head = b64({ alg: opts.alg ?? 'RS256', kid: 'k1' })
  const body = b64({ iss: opts.iss ?? ISSUER, exp: opts.exp ?? now + 300, ...claims })
  const sig = createSign('RSA-SHA256')
    .update(`${head}.${body}`)
    .sign(key.privateKey)
    .toString('base64url')
  return `${head}.${body}.${sig}`
}

function setup() {
  const key = newKey()
  const jwk = { ...key.publicKey.export({ format: 'jwk' }), kid: 'k1' }
  const sign = (claims: Record<string, unknown>, opts = {}) => signWith(key, claims, opts)
  return { sign, verifier: new McpBearerVerifier(accounts, ENV, async () => ({ keys: [jwk] })) }
}

beforeEach(() => findSsoIdentity.mockClear())

describe('loadMcpOAuthConfig', () => {
  it('is off unless SSO, the issuer and a client id are all configured', () => {
    expect(loadMcpOAuthConfig({})).toBeNull()
    expect(loadMcpOAuthConfig({ ...ENV, MCP_OAUTH_CLIENT_IDS: '' })).toBeNull()
    expect(loadMcpOAuthConfig({ ...ENV, OIDC_ENABLED: 'false' })).toBeNull()
    expect(loadMcpOAuthConfig(ENV)).toMatchObject({ issuerUrl: ISSUER, clientIds: ['wb-mcp'] })
  })
})

describe('McpBearerVerifier', () => {
  it('maps a valid token to the account the web login provisioned', async () => {
    const { sign, verifier } = setup()
    const token = sign({ azp: 'wb-mcp', email: 'dev1@de.example.com' })
    expect(await verifier.identify(`Bearer ${token}`)).toEqual({ kind: 'person', identity: PERSON })
  })

  it('treats no credential as no person, and everything unusable as invalid', async () => {
    const { sign, verifier } = setup()
    expect(await verifier.identify(undefined)).toEqual({ kind: 'none' })
    expect(await verifier.identify('Basic abc')).toEqual({ kind: 'invalid' })
    expect(await verifier.identify('Bearer not-a-jwt')).toEqual({ kind: 'invalid' })
    // wrong issuer, expired, unknown client, unverified email, account never signed in on the web
    const bad = [
      sign({ azp: 'wb-mcp', email: 'dev1@de.example.com' }, { iss: 'http://evil.example' }),
      sign(
        { azp: 'wb-mcp', email: 'dev1@de.example.com' },
        { exp: Math.floor(Date.now() / 1000) - 120 },
      ),
      sign({ azp: 'other-client', email: 'dev1@de.example.com' }),
      sign({ azp: 'wb-mcp', email: 'dev1@de.example.com', email_verified: false }),
      sign({ azp: 'wb-mcp', email: 'stranger@de.example.com' }),
    ]
    for (const token of bad)
      expect(await verifier.identify(`Bearer ${token}`)).toEqual({ kind: 'invalid' })
  })

  it('rejects an algorithm other than RS256', async () => {
    const { sign, verifier } = setup()
    const token = sign({ azp: 'wb-mcp', email: 'dev1@de.example.com' }, { alg: 'none' })
    expect(await verifier.identify(`Bearer ${token}`)).toEqual({ kind: 'invalid' })
  })

  it('rejects a token signed by a different key', async () => {
    const { verifier } = setup()
    const token = signWith(newKey(), { azp: 'wb-mcp', email: 'dev1@de.example.com' })
    expect(await verifier.identify(`Bearer ${token}`)).toEqual({ kind: 'invalid' })
  })

  it('falls back to preferred_username, and accepts the client as audience', async () => {
    const { sign, verifier } = setup()
    const token = sign({ aud: ['account', 'wb-mcp'], preferred_username: 'dev1@de.example.com' })
    expect((await verifier.identify(`Bearer ${token}`)).kind).toBe('person')
  })

  it('does nothing while the lane has no OAuth configuration', async () => {
    const off = new McpBearerVerifier(accounts, {} as NodeJS.ProcessEnv)
    expect(off.enabled()).toBe(false)
    expect(await off.identify('Bearer whatever')).toEqual({ kind: 'none' })
    expect(off.metadata('http://h')).toBeNull()
  })

  it('publishes the authorization server in the protected-resource metadata', async () => {
    const { verifier } = setup()
    expect(verifier.metadata('http://backend:3001')).toEqual({
      resource: 'http://backend:3001/api/mcp',
      authorization_servers: [ISSUER],
    })
  })
})
