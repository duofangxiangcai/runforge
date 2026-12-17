export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal'

export interface LogFilters {
  from: string
  to: string
  levels?: LogLevel[]
  context?: string
  reqId?: string
  runId?: string
  username?: string
  text?: string
}

export interface LogLine {
  time: string
  level: LogLevel
  context?: string
  msg: string
  reqId?: string
  runId?: string
  /** Resolved username, or the raw ref when no current user matches. */
  user?: string
  raw: Record<string, unknown>
}
