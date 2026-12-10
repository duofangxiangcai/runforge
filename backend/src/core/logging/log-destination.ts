import pino from 'pino'
import type { RotatingFileStream } from 'rotating-file-stream'
import type { AppRole } from '../app-role'
import { openLogFile, startRetentionSweep } from './log-file'
import { victoriaLogsEndpoint, type LoggingConfig } from './logging.config'
import { reportSinkFailure } from './sink-failure'

type Enabled = Extract<LoggingConfig, { enabled: true }>

const MINUTE_MS = 60_000
/** Unwritten file data held in memory; beyond it lines are dropped (a slow or stuck disk). */
const FILE_BUFFER_BYTES = 8 * 1024 * 1024
/**
 * Lines waiting for VictoriaLogs, in string length (UTF-16 units, about bytes for the mostly ASCII
 * lines); beyond it the oldest half is dropped.
 */
const QUEUE_CHARS = 8 * 1024 * 1024
const FLUSH_MS = 2_000
const PUSH_TIMEOUT_MS = 5_000
/**
 * VictoriaLogs' JSON-line ingestion: every pino field stays a queryable field, `msg` is the message,
 * and only the low-cardinality fields form the stream.
 */
const JSONLINE_PATH =
  'insert/jsonline?_stream_fields=service,env,role&_msg_field=msg&_time_field=time'

/** The rotated file, dropping lines while it is broken or behind; reopened a minute after a failure. */
function fileSink(config: Enabled, role: AppRole) {
  let file: RotatingFileStream = openLogFile(config, role)
  let failedAt = 0
  let closed = false
  return {
    write(line: string) {
      if (closed) return
      if (!file.writable) {
        failedAt ||= Date.now()
        if (Date.now() - failedAt < MINUTE_MS) return
        // The broken stream still holds its descriptor and buffered lines; let both go.
        file.destroy()
        file = openLogFile(config, role, false)
        failedAt = 0
      }
      if (file.writableLength > FILE_BUFFER_BYTES) {
        // A string, not an Error: this runs per dropped line, and a stack trace is not free.
        reportSinkFailure('file', 'log file writes are behind, dropping lines')
        return
      }
      file.write(line)
    },
    async close() {
      closed = true
      if (!file.writable) return
      const ended = new Promise<void>((resolve) => {
        file.once('finish', resolve)
        file.once('error', () => resolve())
      })
      file.end()
      await Promise.race([ended, new Promise((r) => setTimeout(r, PUSH_TIMEOUT_MS).unref())])
    },
  }
}

/**
 * Batches lines for VictoriaLogs and posts them every 2 s, one request at a time. The queue is
 * bounded and a failed batch is dropped, so an unreachable store costs neither memory nor latency.
 */
function victoriaLogsSink(baseUrl: string) {
  const url = victoriaLogsEndpoint(baseUrl, JSONLINE_PATH)
  let queue: string[] = []
  let chars = 0
  let busy = false

  const push = async () => {
    if (queue.length === 0) return
    const body = queue.join('')
    queue = []
    chars = 0
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/stream+json' },
        body,
        signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
      })
      const text = await res.text()
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`)
    } catch (err) {
      reportSinkFailure('victorialogs', err)
    }
  }
  const tick = () => {
    if (busy) return
    busy = true
    void push().finally(() => (busy = false))
  }
  const timer = setInterval(tick, FLUSH_MS)
  timer.unref()

  return {
    write(line: string) {
      queue.push(line)
      chars += line.length
      if (chars <= QUEUE_CHARS) return
      let drop = 0
      while (chars > QUEUE_CHARS / 2) chars -= queue[drop++].length
      queue.splice(0, drop)
      reportSinkFailure('victorialogs', `queue full, dropped the oldest ${drop} lines`)
    },
    async close() {
      clearInterval(timer)
      await push()
    },
  }
}

/**
 * Where log lines go: stdout always; with logging enabled also the rotated file and VictoriaLogs.
 * A failing sink drops its own lines and never blocks or fails the others.
 */
export function buildLogDestination(
  config: LoggingConfig,
  role: AppRole,
): { stream: pino.DestinationStream; close(): Promise<void> } {
  if (!config.enabled) return { stream: process.stdout, close: async () => {} }
  const file = fileSink(config, role)
  const victoriaLogs = victoriaLogsSink(config.victoriaLogsUrl)
  const stopSweep = startRetentionSweep(config, role)
  // Every entry at `trace`: the logger's own level decides, the multistream must not filter again.
  const stream = pino.multistream([
    { level: 'trace', stream: process.stdout },
    { level: 'trace', stream: file },
    { level: 'trace', stream: victoriaLogs },
  ])
  return {
    stream,
    async close() {
      stopSweep()
      await Promise.all([file.close(), victoriaLogs.close()])
    },
  }
}
