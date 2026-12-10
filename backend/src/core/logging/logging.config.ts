import * as fs from 'node:fs'
import * as path from 'node:path'
import { z } from 'zod'

export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace'

export type LoggingConfig =
  | { enabled: false; level: LogLevel }
  | {
      enabled: true
      level: LogLevel
      dir: string
      retentionDays: number
      fileMaxSize: string
      dirMaxSize: string
      victoriaLogsUrl: string
      userRefKey: Buffer
    }

const LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace'] as const

/** Sizes stay in `rotating-file-stream` notation, e.g. `100M`, `2G`. */
const SIZE = /^\d+[KMG]$/

function isHttpUrl(value: string): boolean {
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol)
  } catch {
    return false
  }
}

/**
 * A VictoriaLogs endpoint under the configured base URL. The path is resolved relative to the base,
 * so a path prefix in it (`http://host/vl`) is kept. The write sink and the read client both use it.
 */
export function victoriaLogsEndpoint(baseUrl: string, relativePath: string): URL {
  return new URL(relativePath, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`)
}

/** Always validated, on or off: a typo must not silently turn logging off. */
const baseSchema = z.object({
  LOG_SYSTEM_ENABLED: z.enum(['true', 'false'], 'LOG_SYSTEM_ENABLED must be true or false'),
  LOG_LEVEL: z.enum(LEVELS, `LOG_LEVEL must be one of ${LEVELS.join(', ')}`),
})

/** Only validated when logging is enabled. */
const enabledSchema = z.object({
  LOG_DIR: z.string(),
  LOG_RETENTION_DAYS: z
    .string()
    .regex(/^\d+$/, 'LOG_RETENTION_DAYS must be a positive integer')
    .transform(Number)
    .refine((n) => n >= 1, 'LOG_RETENTION_DAYS must be a positive integer'),
  LOG_FILE_MAX_SIZE: z
    .string()
    .regex(SIZE, 'LOG_FILE_MAX_SIZE must look like 100M (digits + K, M or G)'),
  LOG_DIR_MAX_SIZE: z
    .string()
    .regex(SIZE, 'LOG_DIR_MAX_SIZE must look like 2G (digits + K, M or G)'),
  LOG_VICTORIALOGS_URL: z
    .string('LOG_VICTORIALOGS_URL is required when LOG_SYSTEM_ENABLED=true')
    .min(1, 'LOG_VICTORIALOGS_URL is required when LOG_SYSTEM_ENABLED=true')
    .refine(isHttpUrl, 'LOG_VICTORIALOGS_URL must be an http(s) URL, e.g. http://127.0.0.1:9428'),
  LOG_USER_REF_KEY: z
    .string('LOG_USER_REF_KEY is required when LOG_SYSTEM_ENABLED=true')
    .refine(
      (v) => Buffer.byteLength(v, 'utf8') >= 32,
      'LOG_USER_REF_KEY must be at least 32 bytes',
    ),
})

/** One message naming every bad variable, joined with `; `. */
function fail(error: z.ZodError): never {
  throw new Error(error.issues.map((i) => i.message).join('; '))
}

/** Unset and empty are the same: the default applies. */
function pick(env: NodeJS.ProcessEnv, defaults: Record<string, string | undefined>) {
  const out: Record<string, string | undefined> = {}
  for (const [key, def] of Object.entries(defaults)) out[key] = env[key] || def
  return out
}

/**
 * Reads and validates the `LOG_*` variables. Throws one error listing every bad value (`"<VAR> <problem>; ..."`), so
 * `main.ts` exits before Nest starts. With logging off, only the switch and the level are checked.
 */
export function readLoggingConfig(
  env: NodeJS.ProcessEnv,
  cwd: string = process.cwd(),
): LoggingConfig {
  const base = baseSchema.safeParse(pick(env, { LOG_SYSTEM_ENABLED: 'false', LOG_LEVEL: 'info' }))
  if (!base.success) fail(base.error)
  const level = base.data.LOG_LEVEL
  if (base.data.LOG_SYSTEM_ENABLED === 'false') return { enabled: false, level }

  const on = enabledSchema.safeParse(
    pick(env, {
      LOG_DIR: path.resolve(cwd, 'logs'),
      LOG_RETENTION_DAYS: '30',
      LOG_FILE_MAX_SIZE: '100M',
      LOG_DIR_MAX_SIZE: '2G',
      LOG_VICTORIALOGS_URL: undefined,
      LOG_USER_REF_KEY: undefined,
    }),
  )
  if (!on.success) fail(on.error)
  const dir = path.resolve(cwd, on.data.LOG_DIR)
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.accessSync(dir, fs.constants.W_OK)
  } catch (err) {
    throw new Error(`LOG_DIR is not a writable directory (${dir}): ${(err as Error).message}`)
  }
  return {
    enabled: true,
    level,
    dir,
    retentionDays: on.data.LOG_RETENTION_DAYS,
    fileMaxSize: on.data.LOG_FILE_MAX_SIZE,
    dirMaxSize: on.data.LOG_DIR_MAX_SIZE,
    victoriaLogsUrl: on.data.LOG_VICTORIALOGS_URL,
    userRefKey: Buffer.from(on.data.LOG_USER_REF_KEY, 'utf8'),
  }
}

let cached: LoggingConfig | undefined

/**
 * The process's logging config, read from `process.env` on the first call and shared after that.
 * `main.ts` calls it first thing in `bootstrap`, so a bad value fails startup there; the logging
 * module reads the same result when Nest builds it, never at import time.
 */
export function loggingConfig(): LoggingConfig {
  cached ??= readLoggingConfig(process.env)
  return cached
}
