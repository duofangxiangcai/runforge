import * as fs from 'node:fs'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import pino from 'pino'
import type { LoggingConfig } from './logging.config'
import { buildPinoHttpOptions } from './pino-options'
import { itPosix } from '../testing/posix'

// Loaded per test (jest.resetModules) so every test starts with a fresh sink-failure throttle.
let buildLogDestination: typeof import('./log-destination').buildLogDestination
let logFile: typeof import('./log-file')

type Enabled = Extract<LoggingConfig, { enabled: true }>
type Push = { url: string; body: string; contentType?: string }

/** Replaces a std stream's write with a counter that keeps only what `keep` selects (no jest.fn: it would retain every argument). */
function capture(target: NodeJS.WriteStream, keep: (s: string) => boolean = () => true) {
  const original = target.write
  const lines: string[] = []
  let count = 0
  target.write = ((chunk: string | Uint8Array) => {
    count++
    const s = String(chunk)
    if (keep(s)) lines.push(s)
    return true
  }) as typeof target.write
  return {
    lines,
    count: () => count,
    restore: () => {
      target.write = original
    },
  }
}

async function listen(handler: http.RequestListener) {
  const server = http.createServer(handler)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const stop = () => {
    server.closeAllConnections()
    return new Promise((r) => server.close(r))
  }
  return { url, stop }
}

async function until(cond: () => boolean, ms: number) {
  // performance.now, not Date.now: some specs move Date.now.
  const end = performance.now() + ms
  while (!cond() && performance.now() < end) await new Promise((r) => setTimeout(r, 20))
}

const sinkLines = (lines: string[], sink: string) =>
  lines.filter((l) => l.includes(`"sink":"${sink}"`)).length

describe('buildLogDestination', () => {
  let dir: string
  const config = (url: string, extra: Partial<Enabled> = {}): Enabled => ({
    enabled: true,
    level: 'info',
    dir,
    retentionDays: 30,
    fileMaxSize: '100M',
    dirMaxSize: '2G',
    victoriaLogsUrl: url,
    userRefKey: Buffer.alloc(32),
    ...extra,
  })
  const loggerFor = (cfg: LoggingConfig, stream: pino.DestinationStream) =>
    pino(buildPinoHttpOptions(cfg, stream).pinoHttp as pino.LoggerOptions, stream)
  const files = () => fs.readdirSync(dir).filter((f) => f.startsWith('example-workbench-all-2'))

  beforeEach(async () => {
    jest.resetModules()
    ;({ buildLogDestination } = await import('./log-destination'))
    logFile = await import('./log-file')
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logdest-'))
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  it('writes to stdout only while disabled', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch')
    try {
      const dest = buildLogDestination({ enabled: false, level: 'info' }, 'all')
      expect(dest.stream).toBe(process.stdout)
      await dest.close()
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(fs.readdirSync(dir)).toEqual([])
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('writes a line to stdout, the file and VictoriaLogs', async () => {
    const pushes: Push[] = []
    const stub = await listen((req, res) => {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        pushes.push({ url: req.url ?? '', body, contentType: req.headers['content-type'] })
        res.end()
      })
    })
    const out = capture(process.stdout)
    try {
      const cfg = config(stub.url)
      const dest = buildLogDestination(cfg, 'all')
      loggerFor(cfg, dest.stream).child({ reqId: 'req-1' }).info('hello')
      await dest.close()
      out.restore()

      expect(JSON.parse(out.lines[0])).toMatchObject({ reqId: 'req-1', msg: 'hello' })
      const file = fs.readFileSync(path.join(dir, files()[0]), 'utf8')
      expect(JSON.parse(file)).toMatchObject({ reqId: 'req-1', msg: 'hello' })
      expect(pushes).toHaveLength(1)
      expect(pushes[0].url).toBe(
        '/insert/jsonline?_stream_fields=service,env,role&_msg_field=msg&_time_field=time',
      )
      expect(JSON.parse(pushes[0].body)).toMatchObject({
        reqId: 'req-1',
        msg: 'hello',
        service: 'example-workbench-backend',
        role: 'all',
        level: 'info',
      })
    } finally {
      out.restore()
      await stub.stop()
    }
  })

  // Seen live: /insert/jsonline without this content type answers 200 and stores nothing,
  // so a missing header would lose every line without one failure report.
  it('posts as application/stream+json, without which VictoriaLogs answers 200 and stores nothing', async () => {
    const pushes: Push[] = []
    const stub = await listen((req, res) => {
      pushes.push({ url: req.url ?? '', body: '', contentType: req.headers['content-type'] })
      req.resume().on('end', () => res.end())
    })
    const out = capture(process.stdout)
    try {
      const cfg = config(stub.url)
      const dest = buildLogDestination(cfg, 'all')
      loggerFor(cfg, dest.stream).info('typed')
      await dest.close()
      expect(pushes.map((p) => p.contentType)).toEqual(['application/stream+json'])
    } finally {
      out.restore()
      await stub.stop()
    }
  })

  it('keeps a path prefix of LOG_VICTORIALOGS_URL, as the read client does', async () => {
    const urls: string[] = []
    const stub = await listen((req, res) => {
      urls.push(req.url ?? '')
      req.resume().on('end', () => res.end())
    })
    const out = capture(process.stdout)
    try {
      const cfg = config(`${stub.url}/vl`)
      const dest = buildLogDestination(cfg, 'all')
      loggerFor(cfg, dest.stream).info('prefixed')
      await dest.close()
      expect(urls).toHaveLength(1)
      expect(urls[0].startsWith('/vl/insert/jsonline?')).toBe(true)
    } finally {
      out.restore()
      await stub.stop()
    }
  })

  it('keeps logging fast and bounded while VictoriaLogs never answers', async () => {
    const stub = await listen(() => {
      // accept and never answer
    })
    const out = capture(process.stdout, () => false)
    const err = capture(process.stderr)
    try {
      // Small files keep the disk footprint to a few MB; closed files gzip to almost nothing.
      const cfg = config(stub.url, { fileMaxSize: '1M', dirMaxSize: '2M' })
      const dest = buildLogDestination(cfg, 'all')
      // A bare pino logger: this measures the destination, not the redaction in front of it.
      const pad = 'x'.repeat(1000)
      const run = (stream: pino.DestinationStream) => {
        const log = pino({ base: undefined }, stream)
        const started = performance.now()
        for (let i = 0; i < 50_000; i++) log.info({ pad, i }, 'line')
        return performance.now() - started
      }
      // The same loop with stdout alone, on the same (possibly loaded) machine, is the yardstick.
      const baseline = run(buildLogDestination({ enabled: false, level: 'info' }, 'all').stream)
      const rss = process.memoryUsage().rss
      const elapsed = run(dest.stream)
      const grown = process.memoryUsage().rss - rss

      expect(out.count()).toBe(100_000)
      expect(elapsed).toBeLessThan(2 * baseline + 500)
      expect(grown).toBeLessThan(150 * 1024 * 1024)
      // The first push hangs until its timeout; that failure, and the dropped lines, are one line.
      await until(() => sinkLines(err.lines, 'victorialogs') > 0, 10_000)
      expect(sinkLines(err.lines, 'victorialogs')).toBe(1)

      await stub.stop()
      await dest.close()
      expect(sinkLines(err.lines, 'victorialogs')).toBe(1)
    } finally {
      out.restore()
      err.restore()
      await stub.stop()
    }
  }, 30_000)

  itPosix(
    'keeps logging to stdout when the log directory breaks, and retries a minute later',
    async () => {
      const stub = await listen((_req, res) => res.end())
      const out = capture(process.stdout)
      const err = capture(process.stderr)
      const realNow = Date.now.bind(Date)
      let offset = 0
      const now = jest.spyOn(Date, 'now').mockImplementation(() => realNow() + offset)
      const away = `${dir}-away`
      const open = jest.spyOn(logFile, 'openLogFile')
      try {
        const cfg = config(stub.url, { fileMaxSize: '1K' })
        const dest = buildLogDestination(cfg, 'all')
        const log = loggerFor(cfg, dest.stream)
        log.info('first')
        await until(() => files().length > 0, 2000)
        // A regular file where the directory was: the next rotation fails with ENOTDIR, also for
        // root (CI), which a chmod would not stop.
        fs.renameSync(dir, away)
        fs.writeFileSync(dir, '')
        const pad = 'x'.repeat(300)
        for (let i = 0; i < 20; i++) {
          log.info({ pad, i }, 'line')
          await new Promise((r) => setTimeout(r, 5))
        }
        await until(() => sinkLines(err.lines, 'file') > 0, 2000)
        for (let i = 0; i < 20; i++) log.info({ pad, i }, 'after')

        expect(out.lines.filter((l) => l.includes('"msg":"after"'))).toHaveLength(20)
        expect(sinkLines(err.lines, 'file')).toBe(1)

        // A minute later the file sink reopens on the next line.
        fs.rmSync(dir)
        fs.renameSync(away, dir)
        offset += 61_000
        log.info('back')
        await dest.close()
        const all = files()
          .filter((f) => f.endsWith('.log'))
          .map((f) => fs.readFileSync(path.join(dir, f), 'utf8'))
          .join('')
        expect(all).toContain('"msg":"back"')
        // The reopen lets the broken stream go and leaves the stale-file pass to the start.
        expect(open.mock.calls.map((c) => c[2])).toEqual([undefined, false])
        expect((open.mock.results[0].value as { destroyed: boolean }).destroyed).toBe(true)
      } finally {
        open.mockRestore()
        now.mockRestore()
        out.restore()
        err.restore()
        await stub.stop()
        fs.rmSync(away, { recursive: true, force: true })
      }
    },
    15_000,
  )
})
