import { spawn } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { EnvHttpProxyAgent, getGlobalDispatcher, setGlobalDispatcher } from 'undici'
import { displayProxy, installProxyDispatcher, proxyPlan } from './outbound-proxy'

// The value the charts actually ship, so the test moves when the chart moves.
const STAGING_NO_PROXY =
  'localhost,127.0.0.1,.svc,.svc.cluster.local,.cluster.local,docs.example.com,cids-erpnext.example.com'

describe('proxyPlan', () => {
  it('returns null when nothing is configured, so local development is untouched', () => {
    expect(proxyPlan({})).toBeNull()
  })

  it('reads the three variables the charts set', () => {
    const plan = proxyPlan({
      HTTP_PROXY: 'http://10.117.65.41:8888',
      HTTPS_PROXY: 'http://10.117.65.41:8888',
      NO_PROXY: STAGING_NO_PROXY,
    })
    expect(plan).not.toBeNull()
    expect(plan?.httpProxy).toBe('http://10.117.65.41:8888')
    expect(plan?.httpsProxy).toBe('http://10.117.65.41:8888')
    expect(plan?.bypass).toContain('.svc.cluster.local')
  })

  it('accepts the lowercase spellings, which is what curl and git set', () => {
    const plan = proxyPlan({ http_proxy: 'http://p:8888', no_proxy: 'localhost' })
    expect(plan?.httpProxy).toBe('http://p:8888')
    expect(plan?.bypass).toEqual(['localhost'])
  })

  it('falls back to HTTP_PROXY for https when only the one is set', () => {
    expect(proxyPlan({ HTTP_PROXY: 'http://p:8888' })?.httpsProxy).toBe('http://p:8888')
  })

  // Measured 2026-09-04: NO_PROXY=10.0.0.0/8 does NOT bypass 10.0.93.136 — undici matches host
  // names, a leading-dot suffix, a literal IP or host:port, never a range. A CIDR therefore matches
  // nothing and reports that to nobody, which is the exact failure this package exists to remove.
  it('refuses to start when NO_PROXY contains a CIDR', () => {
    expect(() =>
      proxyPlan({ HTTP_PROXY: 'http://p:8888', NO_PROXY: 'localhost,10.0.0.0/8' }),
    ).toThrow(/10\.0\.0\.0\/8/)
  })

  it('names every offending entry, not just the first', () => {
    expect(() =>
      proxyPlan({ HTTP_PROXY: 'http://p:8888', NO_PROXY: '10.0.0.0/8,192.168.0.0/16' }),
    ).toThrow(/192\.168\.0\.0\/16/)
  })

  it('does not mistake a port for a CIDR', () => {
    expect(proxyPlan({ HTTP_PROXY: 'http://p:8888', NO_PROXY: 'host:8080' })?.bypass).toEqual([
      'host:8080',
    ])
  })

  it('drops empty entries and surrounding spaces rather than passing them on', () => {
    expect(proxyPlan({ HTTP_PROXY: 'http://p:8888', NO_PROXY: ' a , ,b ' })?.bypass).toEqual([
      'a',
      'b',
    ])
  })
})

// WHOLE-BRANCH REVIEW / IMPORTANT 3. Both entry points printed the plan's httpProxy verbatim, and
// an authenticated forward proxy is an ordinary form. The chart values carry no userinfo today, so
// the assertion is the guard rather than the fix for an observed leak.
describe('displayProxy', () => {
  it('never prints the userinfo of an authenticated proxy', () => {
    const shown = displayProxy('http://svc:s3cr3t@10.117.65.41:8888')
    expect(shown).toBe('http://10.117.65.41:8888')
    expect(shown).not.toContain('s3cr3t')
    // The user name is as much of the credential as the password: half of it is still enough to
    // start guessing, and it names a service account.
    expect(shown).not.toContain('svc')
  })

  it('leaves the form the charts actually ship exactly as it is', () => {
    expect(displayProxy('http://10.117.65.41:8888')).toBe('http://10.117.65.41:8888')
  })

  it('drops a path and a query too, rather than only the userinfo', () => {
    expect(displayProxy('http://host:8888/route?token=abc')).toBe('http://host:8888')
  })

  // It renders a log line at boot. Throwing here would turn an unparseable HTTP_PROXY into a crash
  // whose message is about URL parsing, at the exact moment the operator needs to be told what the
  // configuration is.
  it('says so instead of throwing when the URL cannot be parsed', () => {
    expect(displayProxy('not a url')).toBe('(an unparseable proxy URL)')
  })
})

// The stub proxy answers on BOTH paths a forward proxy can be used on and reports which one was
// used. Handling CONNECT is not optional: measured 2026-09-04, undici tunnels even a plain http://
// target, so a double that implements only absolute-form proxying does not fail — it HANGS.
function stubProxy(): Promise<{ server: Server; port: number; seen: string[] }> {
  const seen: string[] = []
  const server = createServer((req, res) => {
    seen.push(`ABSOLUTE ${req.url}`)
    res.end('PROXIED')
  })
  server.on('connect', (req, socket) => {
    seen.push(`CONNECT ${req.url}`)
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    const body = 'PROXIED'
    socket.once('data', () =>
      socket.end(
        `HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
      ),
    )
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: (server.address() as { port: number }).port, seen })
    })
  })
}

function stubOrigin(): Promise<{ server: Server; port: number }> {
  const server = createServer((_req, res) => res.end('DIRECT'))
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: (server.address() as { port: number }).port })
    })
  })
}

// core/testing/, not beside this spec: it is test-only support code, not product code, and
// tsconfig.build.json:45 already excludes core/testing/** from the shipped build (the comment at
// :42-44 says that directory exists for exactly this) while jest.config.js's collectCoverageFrom
// excludes it from coverage too — so this file needs neither counted against it nor compiled in.
const CHILD_FETCH_SCRIPT = join(__dirname, '..', 'testing', 'outbound-proxy.child-fetch.ts')
// BACKEND_ROOT, not __dirname, is passed as the child's cwd: ts-node's default project lookup walks
// up from the cwd it is started in to find the nearest tsconfig.json, and that has to resolve to
// backend/tsconfig.json regardless of which directory the test itself was launched from.
const BACKEND_ROOT = join(__dirname, '..', '..', '..')

// Jest's node test environment runs each spec file in its own vm context — a separate realm from the
// one Node's built-in `fetch` was compiled in. Calling `setGlobalDispatcher` from this file's own
// `undici` import would still reach undici's global-dispatcher registry, but it would write that
// registry onto the INNER realm's globalThis, while the OUTER realm's `fetch` (copied into this
// context by reference, not re-implemented) reads the registry off its OWN globalThis and never
// observes the write. So a bare `fetch(...)` call made directly in this file cannot prove that Node's
// built-in fetch honours an installed dispatcher — only that undici's own exported `fetch` does, which
// was never in question and is not what backend/src's 19 fetch seams and two `new Anthropic()` clients
// depend on.
//
// A spawned child process is one realm — the same topology main.ts and harness/runner/main.ts run in
// production — so the three tests below run installProxyDispatcher() and the fetch that follows it
// inside one instead of in this process. The parent's job is only to start the stub servers, spawn the
// child with the proxy variables (and TARGET_URL) in its environment, and assert on what the child
// printed and what the proxy observed.
//
// This has to be the async `spawn`, not `spawnSync`: the stub proxy and stub origin the child needs to
// reach are HTTP servers running in THIS process, on THIS event loop. `spawnSync` blocks that event
// loop until the child exits — so the child's request would arrive at an already-open TCP connection
// whose HTTP server can never run its handler to answer it, and both sides are then stuck until
// undici's own headers timeout gives up, around five minutes — not forever, just far past anything
// this test should ever wait on. Measured: with `spawnSync` every one of these three tests hung with
// zero output all the way to a 10s/30s/60s external timeout; switching to `spawn` and awaiting `close`
// (not `exit` — see below), the same scenario resolves in well under 5 seconds.
function fetchInChild(env: Record<string, string>, url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-r', 'ts-node/register', CHILD_FETCH_SCRIPT], {
      cwd: BACKEND_ROOT,
      env: {
        ...process.env,
        HTTP_PROXY: '',
        HTTPS_PROXY: '',
        NO_PROXY: '',
        http_proxy: '',
        https_proxy: '',
        no_proxy: '',
        ...env,
        TARGET_URL: url,
      },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk))
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`child fetch timed out after 15s: ${stderr}`))
    }, 15_000)
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    // 'close', not 'exit': 'exit' only guarantees the process has terminated, not that its stdio has
    // finished draining to these listeners — a payload still in flight at that instant would be read
    // as truncated. 'close' fires once every stdio stream the child had has ended.
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) {
        reject(new Error(`child fetch exited ${code}: ${stderr}`))
        return
      }
      resolve(stdout)
    })
  })
}

describe('installProxyDispatcher', () => {
  let proxy: Awaited<ReturnType<typeof stubProxy>>
  let origin: Awaited<ReturnType<typeof stubOrigin>>

  beforeEach(async () => {
    proxy = await stubProxy()
    origin = await stubOrigin()
  })

  afterEach(async () => {
    await new Promise((r) => proxy.server.close(r))
    await new Promise((r) => origin.server.close(r))
  })

  // Division of labour with the three child-process tests below: this one runs
  // installProxyDispatcher's own body — the setGlobalDispatcher(new EnvHttpProxyAgent(...)) call — in
  // THIS process, so it is what gives outbound-proxy.ts line coverage for that call; a child process
  // is invisible to Jest's coverage instrumentation. It proves the installer wires up an
  // EnvHttpProxyAgent built from the given plan. It does NOT prove that Node's built-in global fetch
  // then honours that agent — that is only demonstrable in one realm, which is exactly what the three
  // tests below are for. Neither claims the other's ground.
  it('installs an EnvHttpProxyAgent built from the plan', async () => {
    const original = getGlobalDispatcher()
    try {
      const plan = installProxyDispatcher({ HTTP_PROXY: `http://127.0.0.1:${proxy.port}` })
      expect(plan).toEqual({
        httpProxy: `http://127.0.0.1:${proxy.port}`,
        httpsProxy: `http://127.0.0.1:${proxy.port}`,
        bypass: [],
      })
      expect(getGlobalDispatcher()).toBeInstanceOf(EnvHttpProxyAgent)
    } finally {
      // Leaves no agent open and no global mutated: close the one just installed, then hand back
      // exactly what was here before this test ran.
      await getGlobalDispatcher().close()
      setGlobalDispatcher(original)
    }
  })

  // 20s per test: a cold ts-node/register start (loads the TS compiler, resolves tsconfig.json,
  // type-checks the child script) measured 3.5-8.3s by itself across several runs here, before the
  // fetch it is timed against even runs. The 15s kill in fetchInChild fires first in the real hang
  // case; this is headroom for a loaded CI runner, not the expected time.
  it('installs nothing and returns null when no proxy is configured', async () => {
    expect(installProxyDispatcher({})).toBeNull()
    const body = await fetchInChild({}, `http://127.0.0.1:${origin.port}/probe`)
    expect(body).toBe('DIRECT')
    expect(proxy.seen).toEqual([])
  }, 20_000)

  it('sends a configured host through the proxy', async () => {
    const body = await fetchInChild(
      { HTTP_PROXY: `http://127.0.0.1:${proxy.port}` },
      `http://example.invalid:${origin.port}/probe`,
    )
    expect(body).toBe('PROXIED')
    expect(proxy.seen).toEqual([`CONNECT example.invalid:${origin.port}`])
  }, 20_000)

  // The reverse evidence, and the reason values-*.yaml changes in Task 4: an in-cluster FQDN must
  // NOT reach the proxy, or the KB loses its vector leg to a proxy that cannot route to it.
  it('leaves a NO_PROXY suffix match alone', async () => {
    const body = await fetchInChild(
      { HTTP_PROXY: `http://127.0.0.1:${proxy.port}`, NO_PROXY: '.svc.cluster.local,127.0.0.1' },
      `http://127.0.0.1:${origin.port}/probe`,
    )
    expect(body).toBe('DIRECT')
    expect(proxy.seen).toEqual([])
  }, 20_000)
})
