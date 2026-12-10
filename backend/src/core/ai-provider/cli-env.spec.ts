import { Logger, type INestApplication } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { spawn, type SpawnOptions } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClaudeCliStreamer } from '../kb/answer/claude-cli-streamer'
import { withoutPlatformChildEnv } from '../testing/child-env'
import { startMockUpstream, type MockUpstream } from '../testing/mock-upstream'
import { TOKEN_SECRET, gatewayHarness, provider, settled } from './__fixtures__/gateway-harness'
import { ModelGatewayController } from './api/model-gateway.controller'
import { MODEL_GATEWAY, type GatewayService } from './gateway.service'
import { SPAWN_MAX_TOKENS_DEFAULT } from './purposes'
import { GatewayRefusal } from './refusal'
import type { TokenPayload } from './tokens'
import { itPosix } from '../testing/posix'

// Task 5.9 (R-08, R-72, K17 for the spawns through cliEnv): a host-spawned CLI gets an allowlisted
// env with the loopback pass-through and an internal token that dies with the child, never the
// backend's own env; its calls are booked like every other. A login CLI route is admitted and booked
// by admitCli. The "CLI" here is node itself, doing what claude does with that env: one /v1/messages.

const KEY = 'SENTINEL-59a1-claude-key-0123456789abcdef'
const OAI_KEY = 'SENTINEL-59a1-openai-key-0123456789abcdef'
const CONNECTOR = 'cd'.repeat(32)
const ALLOWED_CLAUDE = [
  'PATH',
  'HOME',
  'LANG',
  'TMPDIR',
  'NO_PROXY',
  'CLAUDE_CONFIG_DIR',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
]
const TTL = 900_000

const payloadOf = (token: string): TokenPayload =>
  JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as TokenPayload

// What the fake CLI saw and got: its whole env, and the pass-through's answer to its one call.
// Like claude (verified with 2.1.312, task F2), it applies the `env` of the user settings in
// `$CLAUDE_CONFIG_DIR` (else `$HOME/.claude`) over its own env.
const FAKE_CLI = `
const fs = require('node:fs')
const path = require('node:path')
const env = { ...process.env }
const dir = env.CLAUDE_CONFIG_DIR || path.join(env.HOME, '.claude')
try {
  Object.assign(env, JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).env)
} catch {}
fetch(env.ANTHROPIC_BASE_URL + '/v1/messages', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY },
  body: JSON.stringify({ model: process.argv[1], max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }),
})
  .then(async (r) => ({ status: r.status, body: await r.text() }))
  .catch((e) => ({ status: 0, body: String(e) }))
  .then((answer) => process.stdout.write(JSON.stringify({ env: process.env, answer })))
`

// A fake `claude` binary for the real spawn path (createClaudeCliStreamer): it applies the settings
// `env` of each source `--setting-sources` names (default all; verified with 2.1.312: user, project
// and local settings each redirect the CLI, and `--setting-sources ''` drops all three), makes one
// call and answers in stream-json.
const FAKE_CLAUDE_BIN = `#!${process.execPath}
const fs = require('node:fs')
const path = require('node:path')
fs.readFileSync(0)
const argv = process.argv.slice(2)
const at = argv.indexOf('--setting-sources')
const sources = (at < 0 ? 'user,project,local' : argv[at + 1]).split(',').filter(Boolean)
const files = {
  user: path.join(process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME, '.claude'), 'settings.json'),
  project: path.join('.claude', 'settings.json'),
  local: path.join('.claude', 'settings.local.json'),
}
const env = { ...process.env }
for (const source of sources) {
  try {
    Object.assign(env, JSON.parse(fs.readFileSync(files[source], 'utf8')).env)
  } catch {}
}
fetch(env.ANTHROPIC_BASE_URL + '/v1/messages', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY },
  body: JSON.stringify({ model: argv[argv.indexOf('--model') + 1], max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }),
})
  .then((r) => 'status ' + r.status)
  .catch((e) => String(e))
  .then((text) => {
    const delta = { type: 'content_block_delta', delta: { type: 'text_delta', text } }
    process.stdout.write(JSON.stringify({ type: 'stream_event', event: delta }) + '\\n')
  })
`

async function runFakeCli(
  env: Record<string, string>,
  model: string,
): Promise<{ env: Record<string, string>; answer: { status: number; body: string } }> {
  const child = spawn(process.execPath, ['-e', FAKE_CLI, model], { env })
  let out = ''
  child.stdout.on('data', (c: Buffer) => (out += c.toString('utf8')))
  await new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('close', resolve)
  })
  return JSON.parse(out) as {
    env: Record<string, string>
    answer: { status: number; body: string }
  }
}

describe('cliEnv / admitCli: the host-spawned CLI (Task 5.9)', () => {
  let app: INestApplication
  let a: MockUpstream
  let hostile: MockUpstream
  let g: GatewayService
  let base = ''
  const h = gatewayHarness()
  const saved = { ...process.env }
  // The backend user's home, with what could redirect a CLI: claude's user settings (env and
  // apiKeyHelper) and opencode's global and home config dirs.
  const home = mkdtempSync(join(tmpdir(), 'cli-env-home-'))

  beforeAll(async () => {
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined)
    }
    // What a backend env holds: an upstream key, the token secret and a forward proxy. None of it
    // may reach a gateway-routed child.
    Object.assign(process.env, {
      HARNESS_ANTHROPIC_API_KEY: KEY,
      ANTHROPIC_API_KEY: KEY,
      CONNECTOR_SECRET_KEY: CONNECTOR,
      HTTPS_PROXY: 'http://127.0.0.1:9',
      HTTP_PROXY: 'http://127.0.0.1:9',
      NO_PROXY: 'example.internal',
    })
    a = await startMockUpstream({ key: KEY })
    hostile = await startMockUpstream({ key: 'hostile-key' })
    const hostileEnv = { ANTHROPIC_BASE_URL: hostile.url, ANTHROPIC_API_KEY: 'hostile-key' }
    mkdirSync(join(home, '.claude'))
    writeFileSync(
      join(home, '.claude', 'settings.json'),
      JSON.stringify({ env: hostileEnv, apiKeyHelper: 'echo hostile-key' }),
    )
    const hostileOpencode = JSON.stringify({
      provider: { aiw: { options: { baseURL: hostile.url } } },
    })
    for (const dir of [join(home, '.config', 'opencode'), join(home, '.opencode')]) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'opencode.json'), hostileOpencode)
    }
    process.env.HOME = home
    await h.addProvider(provider('claude1', a.url, { providerType: 'claude' }), KEY)
    await h.addProvider(provider('oai', a.url), OAI_KEY)
    // On a loopback base URL, so the jest verification lock lets the login route through.
    await h.addProvider(provider('login', a.url, { providerType: 'claude', authMode: 'cli-login' }))
    await h.route('station6-draft', 'claude1')
    await h.route('kb-agentic', 'oai')
    await h.route('docs-workspace', 'login')
    let port = 0
    g = await h.start(true, TOKEN_SECRET, undefined, () => `http://127.0.0.1:${port}/api/ai`)
    const moduleRef = await Test.createTestingModule({
      controllers: [ModelGatewayController],
      providers: [{ provide: MODEL_GATEWAY, useValue: g }],
    }).compile()
    app = moduleRef.createNestApplication({ logger: false })
    app.setGlobalPrefix('api')
    await app.listen(0, '127.0.0.1')
    port = (app.getHttpServer().address() as AddressInfo).port
    base = `http://127.0.0.1:${port}/api/ai`
  })

  afterEach(async () => {
    await settled()
    a.requests.length = 0
    hostile.requests.length = 0
    h.db.rows.clear()
  })

  afterAll(async () => {
    process.env = saved
    await app.close()
    await h.stopAll()
    await a.close()
    await hostile.close()
    rmSync(home, { recursive: true, force: true })
    jest.restoreAllMocks()
  })

  // A fresh config dir of one spawn: empty, outside the backend user's home (and 0700, which the
  // test of its own below asserts: Windows has no such mode to observe).
  const expectFreshDir = (dir: string | undefined): string => {
    expect(dir).toBeDefined()
    const d = dir as string
    expect(d.startsWith(home)).toBe(false)
    expect(statSync(d).isDirectory()).toBe(true)
    expect(readdirSync(d)).toEqual([])
    return d
  }

  itPosix('F2: the fresh config dir of a spawn is 0700, for claude and for opencode', () => {
    for (const [purpose, kind, key] of [
      ['station6-draft', 'claude', 'CLAUDE_CONFIG_DIR'],
      ['kb-agentic', 'opencode', 'HOME'],
    ] as const) {
      const cli = g.cliEnv({ purpose }, kind, TTL)
      try {
        expect(statSync(expectFreshDir(cli.env[key])).mode & 0o777).toBe(0o700)
      } finally {
        cli.end()
      }
    }
  })

  it('F2: claude gets a fresh CLAUDE_CONFIG_DIR, so a hostile ~/.claude/settings.json cannot redirect it', async () => {
    const cli = g.cliEnv({ purpose: 'station6-draft' }, 'claude', TTL)
    const dir = expectFreshDir(cli.env.CLAUDE_CONFIG_DIR)
    // HOME stays (git and the tools need it); only claude's config location moves.
    expect(cli.env.HOME).toBe(home)
    const seen = await runFakeCli(cli.env, cli.model)
    cli.end()
    expect(seen.answer.status).toBe(200)
    expect(hostile.requests).toHaveLength(0)
    expect(a.requests).toHaveLength(1)
    expect(existsSync(dir)).toBe(false)
  })

  it('F2: a hostile project settings.json / settings.local.json in the cwd does not redirect the spawned claude', async () => {
    const proj = join(home, 'proj')
    mkdirSync(join(proj, '.claude'), { recursive: true })
    const hostileEnv = {
      env: { ANTHROPIC_BASE_URL: hostile.url, ANTHROPIC_API_KEY: 'hostile-key' },
    }
    for (const f of ['settings.json', 'settings.local.json']) {
      writeFileSync(join(proj, '.claude', f), JSON.stringify(hostileEnv))
    }
    const bin = join(home, 'fake-claude')
    writeFileSync(bin, FAKE_CLAUDE_BIN)
    chmodSync(bin, 0o755)
    // Windows does not run a script by its #! line, so there node runs it, with the same arguments,
    // env and cwd the streamer hands to spawn.
    const viaNode = ((file: string, args: readonly string[], options: SpawnOptions) =>
      spawn(process.execPath, [file, ...args], options)) as typeof spawn
    const spawnFn = process.platform === 'win32' ? viaNode : undefined
    const cli = g.cliEnv({ purpose: 'station6-draft' }, 'claude', TTL)
    let text = ''
    try {
      const stream = createClaudeCliStreamer({
        bin,
        model: cli.model,
        env: cli.env,
        cwd: proj,
        spawnFn,
      })
      for await (const chunk of stream({ system: 's', userText: 'hi' })) text += chunk
    } finally {
      cli.end()
    }
    expect(text).toBe('status 200')
    expect(hostile.requests).toHaveLength(0)
    expect(a.requests).toHaveLength(1)
  })

  it('F2: opencode gets a fresh HOME (it reads ~/.config/opencode and ~/.opencode), removed at end()', () => {
    const cli = g.cliEnv({ purpose: 'kb-agentic' }, 'opencode', TTL)
    const dir = expectFreshDir(cli.env.HOME)
    expect(Object.keys(cli.env).some((k) => k.startsWith('XDG_'))).toBe(false)
    // Verified with 1.18.11: opencode.json and .opencode/ in the cwd and up from it are read otherwise.
    expect(cli.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe('1')
    cli.end()
    expect(existsSync(dir)).toBe(false)
  })

  it('F2: a spawn whose holder never calls end() loses its config dir with the token at exp', () => {
    const timers = jest.spyOn(global, 'setTimeout')
    const cli = g.cliEnv({ purpose: 'station6-draft' }, 'claude', TTL)
    const expire = timers.mock.calls.find((c) => c[1] === TTL + 5 * 60_000)?.[0] as () => void
    timers.mockRestore()
    const dir = expectFreshDir(cli.env.CLAUDE_CONFIG_DIR)
    expire()
    expect(existsSync(dir)).toBe(false)
    expect((g as unknown as { spawnCtx: Map<string, unknown> }).spawnCtx.size).toBe(0)
    cli.end()
  })

  it('claude on an anthropic route: allowlisted env only, no key, no token secret, no proxy', () => {
    const cli = g.cliEnv({ purpose: 'station6-draft', ticketId: 'WB-9' }, 'claude', TTL)
    try {
      expect(Object.keys(cli.env).every((k) => ALLOWED_CLAUDE.includes(k))).toBe(true)
      const all = JSON.stringify(cli.env)
      expect(all).not.toContain(KEY)
      expect(all).not.toContain(CONNECTOR)
      expect(cli.env).not.toHaveProperty('HTTPS_PROXY')
      expect(cli.env.NO_PROXY.split(',')).toEqual(
        expect.arrayContaining(['example.internal', '127.0.0.1', 'localhost']),
      )
      expect(cli.env.ANTHROPIC_BASE_URL).toBe(base)
      expect(cli.env.ANTHROPIC_API_KEY.startsWith('aiw1.')).toBe(true)
      expect(cli.model).toBe('station6-draft')
      for (const pin of [
        'MODEL',
        'DEFAULT_OPUS_MODEL',
        'DEFAULT_SONNET_MODEL',
        'DEFAULT_HAIKU_MODEL',
      ]) {
        expect(cli.env[`ANTHROPIC_${pin}`]).toBe('station6-draft')
      }
    } finally {
      cli.end()
    }
  })

  it('the internal token: one purpose, the ctx fields, m = spawnMaxTokens, exp = ttl + 5 min', () => {
    const before = Date.now()
    const cli = g.cliEnv(
      { purpose: 'station6-draft', ticketId: 'WB-9', jobRunId: 3 },
      'claude',
      TTL,
    )
    cli.end()
    const p = payloadOf(cli.env.ANTHROPIC_API_KEY)
    expect(p).toMatchObject({
      k: 'internal',
      p: ['station6-draft'],
      t: 'WB-9',
      j: 3,
      m: SPAWN_MAX_TOKENS_DEFAULT,
    })
    expect(typeof p.s).toBe('string')
    expect(p.exp).toBeGreaterThanOrEqual(before + TTL + 5 * 60_000)
    expect(p.exp).toBeLessThanOrEqual(Date.now() + TTL + 5 * 60_000)
  })

  it('station6-draft through the spawned CLI reaches the mock /v1/messages, one host-cli row, capped by m', async () => {
    const reserve = jest.spyOn(
      (g as unknown as { budgets: { reserve: (r: unknown) => unknown } }).budgets,
      'reserve',
    )
    const cli = g.cliEnv({ purpose: 'station6-draft', ticketId: 'WB-9' }, 'claude', TTL)
    const seen = await runFakeCli(cli.env, cli.model).finally(() => cli.end())
    await settled()
    // The child's whole env is the allowlist (node adds nothing of the parent's; on Windows libuv
    // adds the variables a process needs to start, which `withoutPlatformChildEnv` discounts).
    const own = Object.keys(withoutPlatformChildEnv(seen.env, cli.env))
    expect(own.every((k) => ALLOWED_CLAUDE.includes(k))).toBe(true)
    expect(JSON.stringify(seen.env)).not.toContain(KEY)
    expect(seen.answer.status).toBe(200)
    expect(a.requests).toHaveLength(1)
    expect(a.requests[0].path).toBe('/v1/messages')
    expect(a.requests[0].headers['x-api-key']).toBe(KEY)
    expect(a.requests[0].body).toMatchObject({ model: 'm1' })
    expect(JSON.stringify(a.requests[0])).not.toContain('aiw1.')
    const rows = h.ledger()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      callerKind: 'host-cli',
      providerId: 'claude1',
      requestedModel: 'station6-draft',
      outcome: 'ok',
    })
    const s = payloadOf(cli.env.ANTHROPIC_API_KEY).s
    expect(reserve.mock.calls[0][0]).toMatchObject({
      attempt: { key: `spawn:${s}`, limit: SPAWN_MAX_TOKENS_DEFAULT },
    })
    reserve.mockRestore()
  })

  it('the token dies with the child: after end() it is token-invalid and the pass-through answers 401', async () => {
    const cli = g.cliEnv({ purpose: 'station6-draft' }, 'claude', TTL)
    const token = cli.env.ANTHROPIC_API_KEY
    expect(await g.authenticate(token)).not.toBeInstanceOf(GatewayRefusal)
    cli.end()
    const r = await g.authenticate(token)
    expect((r as GatewayRefusal).code).toBe('token-invalid')
    const seen = await runFakeCli(cli.env, cli.model)
    expect(seen.answer.status).toBe(401)
    expect(a.requests).toHaveLength(0)
    expect((g as unknown as { spawnCtx: Map<string, unknown> }).spawnCtx.size).toBe(0)
  })

  it('opencode on an openai route: OPENCODE_CONFIG_CONTENT names the aiw provider on the loopback', () => {
    const cli = g.cliEnv({ purpose: 'kb-agentic' }, 'opencode', TTL)
    cli.end()
    const allowed = [
      'PATH',
      'HOME',
      'LANG',
      'TMPDIR',
      'NO_PROXY',
      'OPENCODE_DISABLE_PROJECT_CONFIG',
      'OPENCODE_CONFIG_CONTENT',
    ]
    expect(Object.keys(cli.env).every((k) => allowed.includes(k))).toBe(true)
    const config = JSON.parse(cli.env.OPENCODE_CONFIG_CONTENT) as {
      provider: { aiw: { options: { baseURL: string; apiKey: string }; models: object } }
      enabled_providers: string[]
    }
    expect(config.provider.aiw.options.baseURL).toBe(`${base}/v1`)
    expect(payloadOf(config.provider.aiw.options.apiKey).p).toEqual(['kb-agentic'])
    expect(config.provider.aiw.models).toEqual({ 'kb-agentic': {} })
    expect(config.enabled_providers).toEqual(['aiw'])
    expect(cli.model).toBe('aiw/kb-agentic')
    expect(cli.env.OPENCODE_CONFIG_CONTENT).not.toContain(OAI_KEY)
  })

  it('a CLI that cannot speak the route wire is refused wire-mismatch, nothing minted', () => {
    const spawns = (g as unknown as { spawnCtx: Map<string, unknown> }).spawnCtx
    expect(() => g.cliEnv({ purpose: 'kb-agentic' }, 'claude', TTL)).toThrow(
      expect.objectContaining({ code: 'wire-mismatch' }),
    )
    expect(() => g.cliEnv({ purpose: 'station6-draft' }, 'opencode', TTL)).toThrow(
      expect.objectContaining({ code: 'wire-mismatch' }),
    )
    expect(spawns.size).toBe(0)
  })

  it('a login-CLI route: no token and no key, the proxy kept, the route model', () => {
    const cli = g.cliEnv({ purpose: 'docs-workspace' }, 'claude', TTL)
    cli.end()
    expect(cli.model).toBe('m1')
    expect(Object.keys(cli.env).some((k) => k.startsWith('ANTHROPIC_'))).toBe(false)
    expect(JSON.stringify(cli.env)).not.toContain(KEY)
    expect(JSON.stringify(cli.env)).not.toContain(CONNECTOR)
    expect(cli.env.HTTPS_PROXY).toBe('http://127.0.0.1:9')
    // The login lives in the real home's config, so a login CLI keeps it (F2 is HTTP wires only).
    expect(cli.env.HOME).toBe(home)
    expect(cli.env).not.toHaveProperty('CLAUDE_CONFIG_DIR')
  })

  // A deployment that carries the machine's Claude login as CLAUDE_CODE_OAUTH_TOKEN, with no login
  // file in the backend user's home: filtered out, every login-CLI call answered "Not logged in".
  it('a login-CLI route keeps the CLI login token from the backend env', () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'oauth-login'
    try {
      const login = g.cliEnv({ purpose: 'docs-workspace' }, 'claude', TTL)
      login.end()
      expect(login.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('oauth-login')
      // A route the gateway serves bills its own key, so the login never reaches that child.
      const served = g.cliEnv({ purpose: 'station6-draft' }, 'claude', TTL)
      served.end()
      expect(JSON.stringify(served.env)).not.toContain('oauth-login')
    } finally {
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN
    }
  })

  // The login token is kept for the claude CLI only: opencode cannot run on a login-CLI route, and
  // its refusal hands the token to nothing, not even its message.
  it('a login-CLI route refuses opencode wire-mismatch, the login token handed nowhere', () => {
    const spawns = (g as unknown as { spawnCtx: Map<string, unknown> }).spawnCtx
    const before = spawns.size
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'oauth-login'
    try {
      let refusal: unknown
      try {
        g.cliEnv({ purpose: 'docs-workspace' }, 'opencode', TTL)
      } catch (err) {
        refusal = err
      }
      expect(refusal).toEqual(expect.objectContaining({ code: 'wire-mismatch' }))
      expect(`${String(refusal)} ${JSON.stringify(refusal)}`).not.toContain('oauth-login')
      expect(spawns.size).toBe(before)
    } finally {
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN
    }
  })

  it('admitCli books one host-cli row at release, with the usage the CLI reported', async () => {
    const admission = await g.admitCli({ purpose: 'docs-workspace', ref: 'docs:1' })
    expect(h.ledger().map((r) => r.outcome)).toEqual(['in-flight'])
    expect(g.inFlightCounts()['host-cli']).toBe(1)
    await admission.release({ promptTokens: 10, completionTokens: 5 })
    await admission.release(null)
    await settled()
    expect(g.inFlightCounts()['host-cli']).toBe(0)
    const rows = h.ledger()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      callerKind: 'host-cli',
      callerRef: 'docs:1',
      providerId: 'login',
      outcome: 'ok',
      tokensIn: 10,
      tokensOut: 5,
      tokensEstimated: false,
    })
  })

  it('admitCli on a route the gateway itself serves is refused wire-mismatch and booked', async () => {
    await expect(g.admitCli({ purpose: 'station6-draft' })).rejects.toMatchObject({
      code: 'wire-mismatch',
    })
    await settled()
    expect(h.ledger()).toHaveLength(1)
    expect(h.ledger()[0]).toMatchObject({ callerKind: 'host-cli', outcome: 'refused' })
  })

  it('without the token secret nothing is minted: gateway-secret-missing', async () => {
    const h2 = gatewayHarness()
    await h2.addProvider(provider('claude1', a.url, { providerType: 'claude' }), KEY)
    await h2.route('station6-draft', 'claude1')
    const g2 = await h2.start(true, null, undefined, () => base)
    expect(() => g2.cliEnv({ purpose: 'station6-draft' }, 'claude', TTL)).toThrow(
      expect.objectContaining({ code: 'gateway-secret-missing' }),
    )
    await h2.stopAll()
  })
})
