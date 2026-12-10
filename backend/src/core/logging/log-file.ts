import { createReadStream, createWriteStream } from 'node:fs'
import { appendFile, readdir, stat, unlink, utimes } from 'node:fs/promises'
import * as path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createGzip } from 'node:zlib'
import { createStream, type RotatingFileStream } from 'rotating-file-stream'
import type { AppRole } from '../app-role'
import type { LoggingConfig } from './logging.config'
import { reportSinkFailure } from './sink-failure'

const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000

export function logFilePrefix(role: AppRole): string {
  return `example-workbench-${role}-`
}

const utcDay = (time: number | Date) => new Date(time).toISOString().slice(0, 10)

/** A closed file's name; rotating-file-stream counts `index` from 1 on a name clash. */
const closedName = (prefix: string, day: string, index: number) =>
  `${prefix}${day}${index > 1 ? `.${index}` : ''}.log.gz`

/** Outside the sweep's name pattern, and the same name across restarts. */
const historyName = (prefix: string) => `${prefix}history.txt`

/**
 * `example-workbench-<role>-YYYY-MM-DD.log`, rotated daily at UTC midnight and at `fileMaxSize` into
 * `example-workbench-<role>-YYYY-MM-DD[.N].log.gz`; `dirMaxSize` caps the closed files (oldest first).
 */
export function openLogFile(
  config: Extract<LoggingConfig, { enabled: true }>,
  role: AppRole,
  /** Off when the sink reopens after a failure: the start already handled the earlier days. */
  compressStale = true,
): RotatingFileStream {
  const prefix = logFilePrefix(role)
  // One instant for the active name and the stale-file check: read twice, a start across UTC
  // midnight would see the live file as yesterday's and gzip it away.
  const opened = Date.now()
  let day = utcDay(opened)
  const active = () => `${prefix}${day}.log`
  const stream = createStream(
    // rotating-file-stream calls this with `null` for the active file.
    (time, index) => (time ? closedName(prefix, utcDay(time), index ?? 1) : active()),
    {
      interval: '1d',
      intervalBoundary: true,
      intervalUTC: true,
      size: config.fileMaxSize,
      compress: 'gzip',
      maxSize: config.dirMaxSize,
      // A fixed name, so `maxSize` keeps counting the files earlier processes closed.
      history: historyName(prefix),
      path: config.dir,
    },
  )
  // rotating-file-stream keeps the active name it got at start; give the reopened file today's date.
  // ponytail: private field; a restart on a later day is covered by compressStaleLogFiles below.
  stream.on('rotated', () => {
    day = utcDay(Date.now())
    ;(stream as unknown as { filename: string }).filename = path.join(config.dir, active())
  })
  stream.on('error', (err) => reportSinkFailure('file', err))
  if (compressStale) void compressStaleLogFiles(config.dir, role, new Date(opened))
  return stream
}

/**
 * Gzips this role's active files from an earlier UTC day, which a process that stopped before
 * midnight left behind, into the name rotation would have given them, keeping their mtime for the
 * retention sweep, and enters them into the history `dirMaxSize` counts. Returns the new basenames;
 * failures are reported, never thrown.
 */
export async function compressStaleLogFiles(
  dir: string,
  role: AppRole,
  now: Date = new Date(),
): Promise<string[]> {
  const prefix = logFilePrefix(role)
  const stale = new RegExp(`^example-workbench-${role}-(\\d{4}-\\d{2}-\\d{2})\\.log$`)
  const today = utcDay(now)
  const done: string[] = []
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    const names = new Set(entries.map((e) => e.name))
    for (const entry of entries) {
      const day = stale.exec(entry.name)?.[1]
      if (!entry.isFile() || !day || day === today) continue
      let index = 1
      while (names.has(closedName(prefix, day, index))) index++
      const name = closedName(prefix, day, index)
      names.add(name)
      const source = path.join(dir, entry.name)
      const target = path.join(dir, name)
      try {
        const { atime, mtime } = await stat(source)
        await pipeline(
          createReadStream(source),
          createGzip(),
          createWriteStream(target, { flags: 'wx' }),
        )
        await utimes(target, atime, mtime)
        await unlink(source)
        await appendFile(path.join(dir, historyName(prefix)), `${target}\n`)
        done.push(name)
      } catch (err) {
        reportSinkFailure('file', err)
      }
    }
  } catch (err) {
    reportSinkFailure('file', err)
  }
  return done
}

/**
 * Deletes this role's own log files (matched by name, regular files only) last modified more than
 * `retentionDays` ago. Returns the deleted basenames; failures are reported, never thrown.
 */
export async function sweepOldLogFiles(
  dir: string,
  role: AppRole,
  retentionDays: number,
  now: Date = new Date(),
): Promise<string[]> {
  const own = new RegExp(`^example-workbench-${role}-\\d{4}-\\d{2}-\\d{2}(\\.\\d+)?\\.log(\\.gz)?$`)
  const cutoff = now.getTime() - retentionDays * DAY_MS
  const deleted: string[] = []
  try {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !own.test(entry.name)) continue
      const file = path.join(dir, entry.name)
      try {
        const { mtimeMs } = await stat(file)
        if (mtimeMs >= cutoff) continue
        await unlink(file)
        deleted.push(entry.name)
      } catch (err) {
        reportSinkFailure('retention', err)
      }
    }
  } catch (err) {
    reportSinkFailure('retention', err)
  }
  return deleted
}

/** Runs the sweep now and then hourly; returns the stop function. */
export function startRetentionSweep(
  config: Extract<LoggingConfig, { enabled: true }>,
  role: AppRole,
): () => void {
  const sweep = () => void sweepOldLogFiles(config.dir, role, config.retentionDays)
  sweep()
  const timer = setInterval(sweep, HOUR_MS)
  timer.unref()
  return () => clearInterval(timer)
}
