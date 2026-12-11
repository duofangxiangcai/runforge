import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { gunzipSync } from 'node:zlib'
import type { LoggingConfig } from './logging.config'

// Loaded per test (jest.resetModules) so every test starts with a fresh sink-failure throttle.
let compressStaleLogFiles: typeof import('./log-file').compressStaleLogFiles
let logFilePrefix: typeof import('./log-file').logFilePrefix
let openLogFile: typeof import('./log-file').openLogFile
let startRetentionSweep: typeof import('./log-file').startRetentionSweep
let sweepOldLogFiles: typeof import('./log-file').sweepOldLogFiles

const DAY = 86_400_000

function config(dir: string, extra: Partial<LoggingConfig> = {}) {
  return {
    enabled: true,
    level: 'info',
    dir,
    retentionDays: 30,
    fileMaxSize: '100M',
    dirMaxSize: '2G',
    victoriaLogsUrl: 'http://127.0.0.1:1',
    userRefKey: Buffer.alloc(32),
    ...extra,
  } as Extract<LoggingConfig, { enabled: true }>
}

describe('log files', () => {
  let dir: string
  beforeEach(async () => {
    jest.resetModules()
    ;({ compressStaleLogFiles, logFilePrefix, openLogFile, startRetentionSweep, sweepOldLogFiles } =
      await import('./log-file'))
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logfile-'))
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  function aged(name: string, days: number, kind: 'file' | 'dir' = 'file') {
    const p = path.join(dir, name)
    if (kind === 'dir') fs.mkdirSync(p)
    else fs.writeFileSync(p, 'x')
    const t = new Date(Date.now() - days * DAY)
    fs.utimesSync(p, t, t)
  }

  it('names the prefix after the role', () => {
    expect(logFilePrefix('worker')).toBe('example-workbench-worker-')
  })

  it("sweeps only this role's own files older than the retention", async () => {
    aged('example-workbench-all-2026-09-01.log.gz', 40)
    aged('example-workbench-all-2026-10-20.log', 2)
    aged('other-app.log', 40)
    aged('example-workbench-worker-2026-09-01.log.gz', 40)
    aged('example-workbench-all-old', 40, 'dir')

    await expect(sweepOldLogFiles(dir, 'all', 30)).resolves.toEqual([
      'example-workbench-all-2026-09-01.log.gz',
    ])
    expect(fs.readdirSync(dir).sort()).toEqual([
      'example-workbench-all-2026-10-20.log',
      'example-workbench-all-old',
      'example-workbench-worker-2026-09-01.log.gz',
      'other-app.log',
    ])
  })

  it('matches numbered and compressed names, and reports a missing directory instead of throwing', async () => {
    aged('example-workbench-all-2026-09-01.2.log.gz', 40)
    aged('example-workbench-all-2026-09-01.log', 40)
    aged('example-workbench-all-2026-09-01.log.txt', 40)
    expect((await sweepOldLogFiles(dir, 'all', 30)).sort()).toEqual([
      'example-workbench-all-2026-09-01.2.log.gz',
      'example-workbench-all-2026-09-01.log',
    ])
    const lines: string[] = []
    const err = jest
      .spyOn(process.stderr, 'write')
      .mockImplementation((s) => (lines.push(String(s)), true))
    try {
      await expect(sweepOldLogFiles(path.join(dir, 'nope'), 'all', 30)).resolves.toEqual([])
      // Its own key: a failing sweep must not hide a failing file write for a minute.
      expect(lines.map((l) => JSON.parse(l).sink)).toEqual(['retention'])
    } finally {
      err.mockRestore()
    }
  })

  it('starts the sweep at once and stops it', async () => {
    aged('example-workbench-api-2026-09-01.log.gz', 40)
    const stop = startRetentionSweep(config(dir), 'api')
    try {
      for (let i = 0; i < 50 && fs.readdirSync(dir).length > 0; i++)
        await new Promise((r) => setTimeout(r, 10))
      expect(fs.readdirSync(dir)).toEqual([])
    } finally {
      stop()
    }
  })

  it('opens example-workbench-<role>-<UTC date>.log and rotates into .log.gz', async () => {
    const today = new Date().toISOString().slice(0, 10)
    const stream = openLogFile(config(dir, { fileMaxSize: '1K' }), 'all')
    await new Promise((r) => stream.once('open', r))
    const rotated = new Promise<string>((r) => stream.once('rotated', r))
    stream.write('a'.repeat(2048) + '\n')
    expect(path.basename(await rotated)).toBe(`example-workbench-all-${today}.log.gz`)
    await new Promise((r) => stream.once('open', r))
    stream.write('b\n')
    await new Promise((r) => stream.end(r))
    expect(fs.readFileSync(path.join(dir, `example-workbench-all-${today}.log`), 'utf8')).toBe(
      'b\n',
    )
    expect(fs.existsSync(path.join(dir, `example-workbench-all-${today}.log.gz`))).toBe(true)
  })

  it("gzips this role's active files from an earlier UTC day into the next free rotated name", async () => {
    fs.writeFileSync(path.join(dir, 'example-workbench-all-2026-10-20.log'), 'old\n')
    fs.utimesSync(
      path.join(dir, 'example-workbench-all-2026-10-20.log'),
      1_700_000_000,
      1_700_000_000,
    )
    aged('example-workbench-all-2026-10-20.log.gz', 2)
    aged('example-workbench-all-2026-10-22.log', 0)
    aged('example-workbench-worker-2026-10-20.log', 2)
    aged('example-workbench-all-2026-10-20.log.txt', 2)

    await expect(
      compressStaleLogFiles(dir, 'all', new Date('2026-10-22T08:00:00Z')),
    ).resolves.toEqual(['example-workbench-all-2026-10-20.2.log.gz'])
    expect(fs.readdirSync(dir).sort()).toEqual([
      'example-workbench-all-2026-10-20.2.log.gz',
      'example-workbench-all-2026-10-20.log.gz',
      'example-workbench-all-2026-10-20.log.txt',
      'example-workbench-all-2026-10-22.log',
      'example-workbench-all-history.txt',
      'example-workbench-worker-2026-10-20.log',
    ])
    const gz = path.join(dir, 'example-workbench-all-2026-10-20.2.log.gz')
    expect(gunzipSync(fs.readFileSync(gz)).toString()).toBe('old\n')
    // The old mtime stays, so the retention sweep ages it from its last write.
    expect(fs.statSync(gz).mtimeMs).toBe(1_700_000_000_000)
    // dirMaxSize counts it from the next rotation on.
    expect(fs.readFileSync(path.join(dir, 'example-workbench-all-history.txt'), 'utf8')).toBe(
      `${gz}\n`,
    )
  })

  it('compresses the stale files when it opens the log file', async () => {
    aged('example-workbench-all-2026-09-30.log', 1)
    const stream = openLogFile(config(dir), 'all')
    try {
      for (
        let i = 0;
        i < 100 && fs.existsSync(path.join(dir, 'example-workbench-all-2026-09-30.log'));
        i++
      )
        await new Promise((r) => setTimeout(r, 10))
      expect(fs.existsSync(path.join(dir, 'example-workbench-all-2026-09-30.log.gz'))).toBe(true)
      expect(fs.existsSync(path.join(dir, 'example-workbench-all-2026-09-30.log'))).toBe(false)
    } finally {
      await new Promise((r) => stream.end(r))
    }
  })

  it('never takes the live file for a stale one, whatever the wall clock says', async () => {
    // Date.now stands just before a UTC midnight that the real clock has long passed.
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-20T23:59:59.900Z'))
    try {
      const stream = openLogFile(config(dir), 'all')
      await new Promise((r) => stream.once('open', r))
      stream.write('live\n')
      await new Promise((r) => setTimeout(r, 100))
      await new Promise((r) => stream.end(r))
      expect(fs.readdirSync(dir)).toEqual(['example-workbench-all-2026-10-20.log'])
    } finally {
      jest.restoreAllMocks()
    }
  })
})
