import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startMockUpstream } from '../testing/mock-upstream'

// scripts/ai-restart-ready.sh and scripts/gateway-contract.sh as a restart would run them: child
// processes against a stub HTTP server. The stub is the only thing they talk to.

const SCRIPTS = join(__dirname, '../../../../scripts')
const READY = join(SCRIPTS, 'ai-restart-ready.sh')

type Run = { code: number | null; out: string }
function run(
  file: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; input?: string } = {},
): Promise<Run> {
  return new Promise((resolve) => {
    const c = spawn('bash', [file, ...args], {
      stdio: [opts.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...opts.env },
    })
    if (opts.input !== undefined) c.stdin?.end(opts.input)
    let out = ''
    c.stdout?.on('data', (d: Buffer) => (out += d))
    c.stderr?.on('data', (d: Buffer) => (out += d))
    c.on('close', (code) => resolve({ code, out }))
  })
}

const idle = { backend: 0, attempt: 0, hostCli: 0, client: 0 }

describe('ai-restart-ready.sh', () => {
  let server: Server
  let port: number
  let answer: (n: number) => { status: number; body?: unknown; hang?: boolean }
  let hits = 0

  beforeAll(async () => {
    server = createServer((req, res) => {
      hits++
      const a = answer(hits)
      if (a.hang) return // never answers: the script's 5 s timeout must end it
      res.writeHead(a.status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(a.body ?? {}))
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    port = (server.address() as AddressInfo).port
  })
  afterAll(() => {
    server.closeAllConnections()
    server.close()
  })
  beforeEach(() => {
    hits = 0
  })
  const ok = (over = {}) => ({
    status: 200,
    body: { inFlight: idle, runningAttempts: 0, gateway: 'holder', ...over },
  })

  it('no listener: exit 0, backend not running', async () => {
    const dead = createServer()
    await new Promise<void>((r) => dead.listen(0, '127.0.0.1', r))
    const p = (dead.address() as AddressInfo).port
    await new Promise((r) => dead.close(r))
    const r = await run(READY, ['--port', String(p)])
    expect(r).toEqual({ code: 0, out: expect.stringContaining('backend not running, 0 in flight') })
  })

  it('404: exit 0 without waiting, even with --wait-holder', async () => {
    answer = () => ({ status: 404 })
    const r = await run(READY, ['--port', String(port), '--wait-holder'])
    expect(r.code).toBe(0)
    expect(r.out).toContain('ready (no gateway on this build)')
    expect(hits).toBe(1)
  })

  it('500: exit 1, readiness unknown', async () => {
    answer = () => ({ status: 500 })
    const r = await run(READY, ['--port', String(port)])
    expect(r.code).toBe(1)
    expect(r.out).toContain('readiness unknown')
  })

  it('no answer within 5 s: exit 1, readiness unknown', async () => {
    answer = () => ({ status: 200, hang: true })
    const r = await run(READY, ['--port', String(port)])
    expect(r.code).toBe(1)
    expect(r.out).toContain('readiness unknown')
  }, 15_000)

  it('idle: exit 0', async () => {
    answer = () => ok()
    expect((await run(READY, ['--port', String(port)])).code).toBe(0)
  })

  it('calls in flight: exit 1 naming the count', async () => {
    answer = () => ok({ inFlight: { ...idle, attempt: 2 } })
    const r = await run(READY, ['--port', String(port)])
    expect(r.code).toBe(1)
    expect(r.out).toContain('2 attempt call(s) in flight')
  })

  it('--force: exit 0 with a warning', async () => {
    answer = () => ok({ inFlight: { ...idle, attempt: 2 } })
    const r = await run(READY, ['--port', String(port), '--force'])
    expect(r.code).toBe(0)
    expect(r.out).toContain('WARNING')
  })

  it('--wait-holder: secondary, then holder after 2 s: exit 0', async () => {
    const t0 = Date.now()
    answer = () => ok({ gateway: Date.now() - t0 < 2000 ? 'secondary' : 'holder' })
    const r = await run(READY, ['--port', String(port), '--wait-holder'])
    expect(r.code).toBe(0)
    expect(Date.now() - t0).toBeGreaterThanOrEqual(2000)
  }, 15_000)

  // R1: a start script outside the repo calls the snippet; a checkout without the script is ready.
  describe('--start-snippet', () => {
    async function snippet(path: string, args = ''): Promise<Run> {
      const s = await run(READY, ['--start-snippet'])
      expect(s.code).toBe(0)
      // Quoted as a start script would have to write it: an unquoted Windows path (C:\...) loses
      // its backslashes to bash, and the snippet would take the present script for a missing one.
      const quoted = `'${path.replace(/'/g, `'\\''`)}'`
      const line = s.out.trim().replace('<checkout>/scripts/ai-restart-ready.sh', () => quoted)
      return new Promise((resolve) => {
        const c = spawn('bash', ['-c', `set -- ${args}; ${line}; echo "continued"`], {
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        let out = ''
        c.stdout.on('data', (d: Buffer) => (out += d))
        c.stderr.on('data', (d: Buffer) => (out += d))
        c.on('close', (code) => resolve({ code, out }))
      })
    }

    it('a missing script file never blocks the start', async () => {
      const r = await snippet('/nonexistent/scripts/ai-restart-ready.sh')
      expect(r.code).toBe(0)
      expect(r.out).toContain('no readiness script in this checkout: treated as ready')
      expect(r.out).toContain('continued')
    })

    it('a present script that says not ready stops the start', async () => {
      answer = () => ok({ inFlight: { ...idle, client: 1 } })
      const r = await snippet(READY, `--port ${port}`)
      expect(r.code).toBe(1)
      expect(r.out).not.toContain('continued')
    })

    it('a present script on an old build (404) lets the start go on', async () => {
      answer = () => ({ status: 404 })
      const r = await snippet(READY, `--port ${port}`)
      expect(r.code).toBe(0)
      expect(r.out).toContain('continued')
    })
  })
})

describe('gateway-contract.sh', () => {
  const CONTRACT = join(SCRIPTS, 'gateway-contract.sh')

  it('streams one completion from the mock, token from GATEWAY_TOKEN', async () => {
    const mock = await startMockUpstream({ key: 'contract-key' })
    try {
      const r = await run(CONTRACT, [`${mock.url}/v1`], { env: { GATEWAY_TOKEN: 'contract-key' } })
      expect(r).toEqual({ code: 0, out: expect.stringContaining('ok: streamed one completion') })
      expect(mock.requests).toHaveLength(1)
    } finally {
      await mock.close()
    }
  })

  it('reads the token from stdin when GATEWAY_TOKEN is unset', async () => {
    const mock = await startMockUpstream({ key: 'contract-key' })
    try {
      const r = await run(CONTRACT, [`${mock.url}/v1`], {
        env: { GATEWAY_TOKEN: '' },
        input: 'contract-key\n',
      })
      expect(r).toEqual({ code: 0, out: expect.stringContaining('ok: streamed one completion') })
    } finally {
      await mock.close()
    }
  })

  it('never puts the token on a command line (curl argv)', async () => {
    // A stand-in curl on PATH records its argv; the token may only reach it through a header file.
    const dir = mkdtempSync(join(tmpdir(), 'contract-'))
    try {
      writeFileSync(
        join(dir, 'curl'),
        `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${dir}/argv"\nfor a in "$@"; do case "$a" in @*) cat "\${a#@}" >> "${dir}/headers";; esac; done\necho 'data: [DONE]'\n`,
        { mode: 0o755 },
      )
      const r = await run(CONTRACT, ['http://127.0.0.1:9/v1'], {
        env: { GATEWAY_TOKEN: 'aiw1.secret-token', PATH: `${dir}:${process.env.PATH}` },
      })
      expect(r.code).toBe(0)
      expect(readFileSync(join(dir, 'argv'), 'utf8')).not.toContain('secret-token')
      expect(readFileSync(join(dir, 'headers'), 'utf8')).toContain('Bearer aiw1.secret-token')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses a token passed on argv, sends nothing', async () => {
    const mock = await startMockUpstream({ key: 'contract-key' })
    try {
      const r = await run(CONTRACT, [`${mock.url}/v1`, 'aiw1.secret-token'])
      expect(r.code).toBe(2)
      expect(mock.requests).toHaveLength(0)
    } finally {
      await mock.close()
    }
  })

  it('fails on an answer that is not an event stream', async () => {
    const plain = createServer((_, res) => res.end('{"error":"nope"}'))
    await new Promise<void>((r) => plain.listen(0, '127.0.0.1', r))
    try {
      const base = `http://127.0.0.1:${(plain.address() as AddressInfo).port}`
      const r = await run(CONTRACT, [base], { env: { GATEWAY_TOKEN: 'x' } })
      expect(r.code).toBe(1)
    } finally {
      plain.closeAllConnections()
      plain.close()
    }
  })
})
