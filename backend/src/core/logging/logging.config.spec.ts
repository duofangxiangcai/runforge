import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { readLoggingConfig } from './logging.config'

describe('readLoggingConfig', () => {
  let tmp: string
  const KEY = 'k'.repeat(32)
  const on = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
    LOG_SYSTEM_ENABLED: 'true',
    LOG_DIR: path.join(tmp, 'logs'),
    LOG_VICTORIALOGS_URL: 'http://127.0.0.1:9428',
    LOG_USER_REF_KEY: KEY,
    ...extra,
  })

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'logcfg-'))
  })
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

  it('defaults to disabled at info', () => {
    expect(readLoggingConfig({})).toEqual({ enabled: false, level: 'info' })
  })

  it('rejects a bad switch and a bad level', () => {
    expect(() => readLoggingConfig({ LOG_SYSTEM_ENABLED: 'yes' })).toThrow(/LOG_SYSTEM_ENABLED/)
    expect(() => readLoggingConfig({ LOG_LEVEL: 'verbose' })).toThrow(/LOG_LEVEL/)
  })

  it('reads an enabled config with defaults', () => {
    const cfg = readLoggingConfig(on())
    expect(cfg).toMatchObject({
      enabled: true,
      level: 'info',
      retentionDays: 30,
      fileMaxSize: '100M',
      dirMaxSize: '2G',
      victoriaLogsUrl: 'http://127.0.0.1:9428',
    })
    if (!cfg.enabled) throw new Error('unreachable')
    expect(path.isAbsolute(cfg.dir)).toBe(true)
    expect(cfg.userRefKey).toEqual(Buffer.from(KEY, 'utf8'))
  })

  it('defaults LOG_DIR to <cwd>/logs', () => {
    const cfg = readLoggingConfig(on({ LOG_DIR: undefined }), tmp)
    expect(cfg).toMatchObject({ dir: path.join(tmp, 'logs') })
  })

  it('requires the VictoriaLogs URL and a 32-byte key', () => {
    expect(() => readLoggingConfig(on({ LOG_VICTORIALOGS_URL: undefined }))).toThrow(
      /LOG_VICTORIALOGS_URL/,
    )
    expect(() => readLoggingConfig(on({ LOG_USER_REF_KEY: undefined }))).toThrow(/LOG_USER_REF_KEY/)
    expect(() => readLoggingConfig(on({ LOG_USER_REF_KEY: 'k'.repeat(31) }))).toThrow(
      /LOG_USER_REF_KEY/,
    )
  })

  it.each(['127.0.0.1:9428', 'victorialogs', 'ftp://host:9428'])(
    'rejects LOG_VICTORIALOGS_URL %j as not an http(s) URL',
    (url) => {
      expect(() => readLoggingConfig(on({ LOG_VICTORIALOGS_URL: url }))).toThrow(
        'LOG_VICTORIALOGS_URL must be an http(s) URL',
      )
    },
  )

  it('accepts an https URL with a path prefix', () => {
    const config = readLoggingConfig(on({ LOG_VICTORIALOGS_URL: 'https://logs.example/vl' }))
    expect(config.enabled && config.victoriaLogsUrl).toBe('https://logs.example/vl')
  })

  it('names every bad variable in one message', () => {
    expect(() =>
      readLoggingConfig(on({ LOG_RETENTION_DAYS: '0', LOG_DIR_MAX_SIZE: '2T' })),
    ).toThrow(/LOG_RETENTION_DAYS.*; LOG_DIR_MAX_SIZE/)
  })

  it('rejects bad retention and sizes', () => {
    expect(() => readLoggingConfig(on({ LOG_RETENTION_DAYS: '0' }))).toThrow(/LOG_RETENTION_DAYS/)
    expect(() => readLoggingConfig(on({ LOG_RETENTION_DAYS: 'abc' }))).toThrow(/LOG_RETENTION_DAYS/)
    expect(() => readLoggingConfig(on({ LOG_FILE_MAX_SIZE: '100MB' }))).toThrow(/LOG_FILE_MAX_SIZE/)
    expect(() => readLoggingConfig(on({ LOG_DIR_MAX_SIZE: '2T' }))).toThrow(/LOG_DIR_MAX_SIZE/)
  })

  it('ignores the enabled-only variables while off', () => {
    expect(readLoggingConfig({ LOG_RETENTION_DAYS: 'abc' })).toEqual({
      enabled: false,
      level: 'info',
    })
  })

  it('creates a missing LOG_DIR and rejects a file', () => {
    const dir = path.join(tmp, 'a', 'b')
    readLoggingConfig(on({ LOG_DIR: dir }))
    expect(fs.statSync(dir).isDirectory()).toBe(true)
    const file = path.join(tmp, 'f')
    fs.writeFileSync(file, '')
    expect(() => readLoggingConfig(on({ LOG_DIR: file }))).toThrow(/LOG_DIR/)
  })
})
