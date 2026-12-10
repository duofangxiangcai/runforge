import { Logger } from '@nestjs/common'
import { logBaseFields } from './pino-options'
import { redactDeep } from './redaction'

/**
 * One pino-shaped JSON line (no newline) for a failure before the app is up. `bufferLogs` holds
 * Nest's own output until `useLogger` runs, so a failure during `create` would otherwise exit
 * with nothing printed.
 */
export function fatalStartupLine(err: unknown, now: Date = new Date()): string {
  let base: Record<string, string>
  try {
    base = logBaseFields()
  } catch {
    // A bad APP_ROLE is itself a startup failure; the line must still go out.
    base = {
      service: 'example-workbench-backend',
      role: 'unknown',
      env: process.env.APP_ENV ?? process.env.NODE_ENV ?? 'unknown',
    }
  }
  const e = err instanceof Error ? err : undefined
  return JSON.stringify(
    redactDeep({
      level: 'fatal',
      time: now.toISOString(),
      ...base,
      context: 'Bootstrap',
      msg: 'Workbench API failed to start',
      err: {
        type: e?.name ?? typeof err,
        message: e?.message ?? String(err),
        stack: e?.stack,
      },
    }),
  )
}

/**
 * Flush Nest's buffered lines, write the fatal line synchronously to stderr (files and pipes are
 * synchronous on Linux, so `exit` cannot drop it), then exit 1.
 */
export function exitOnStartupFailure(
  err: unknown,
  proc: { stderr: { write(s: string): unknown }; exit(code: number): unknown } = process,
): void {
  try {
    Logger.flush()
  } catch {
    // Never let the flush hide the fatal line.
  }
  proc.stderr.write(fatalStartupLine(err) + '\n')
  proc.exit(1)
}
