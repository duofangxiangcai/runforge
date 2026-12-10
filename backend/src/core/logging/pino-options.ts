import type { IncomingMessage, ServerResponse } from 'node:http'
import pino from 'pino'
import type { Params } from 'nestjs-pino'
import { appRole } from '../app-role'
import { currentLogBindings } from './log-context'
import type { LoggingConfig } from './logging.config'
import { REDACT_PATHS, redactDeep, redactUrl } from './redaction'
import { REQUEST_ID_HEADER, resolveRequestId } from './request-id'

/** Health probes and the metrics scrape would drown the access log. */
const IGNORED = /^\/(api\/health(\/|\?|$)|metrics(\?|$))/

/** The fields on every line: service, role, env. Also used by the fatal startup line. */
export function logBaseFields(): { service: string; role: string; env: string } {
  return {
    service: 'example-workbench-backend',
    role: appRole(),
    env: process.env.APP_ENV ?? process.env.NODE_ENV ?? 'unknown',
  }
}

export function buildPinoHttpOptions(
  config: LoggingConfig,
  stream: pino.DestinationStream,
): Params {
  return {
    pinoHttp: {
      level: config.level,
      stream,
      base: logBaseFields(),
      timestamp: pino.stdTimeFunctions.isoTime,
      // The correlation fields of the current log context (log-context.ts). `reqId` only from a tick:
      // a request's id is already a binding of its request logger, and must not appear twice.
      mixin: () => {
        const ctx = currentLogBindings()
        if (!ctx) return {}
        const out: Record<string, string> = {}
        if (ctx.reqId) out.reqId = ctx.reqId
        if (ctx.runId) out.runId = ctx.runId
        if (ctx.userRef) out.userRef = ctx.userRef
        return out
      },
      formatters: { level: (label) => ({ level: label }), log: (obj) => redactDeep(obj) },
      redact: { paths: REDACT_PATHS, censor: '[Redacted]' },
      // The id is a binding of the request logger, so every line written during the request has it.
      quietReqLogger: true,
      genReqId: (req: IncomingMessage, res: ServerResponse) => {
        const id = resolveRequestId(req.headers[REQUEST_ID_HEADER])
        res.setHeader(REQUEST_ID_HEADER, id)
        return id
      },
      autoLogging: { ignore: (req: IncomingMessage) => IGNORED.test(req.url ?? '') },
      customLogLevel: (_req, res, err) => levelOf(res.statusCode, err),
      serializers: {
        req: (req: { method?: string; url?: string }) => ({
          method: req.method,
          url: redactUrl(req.url ?? ''),
        }),
        res: (res: { statusCode?: number }) => ({ statusCode: res.statusCode }),
      },
    },
  }
}

// The level a finished request is logged at: a thrown error or a 5xx is an error, a 4xx a warning.
function levelOf(statusCode: number, err: Error | undefined): 'error' | 'warn' | 'info' {
  if (err || statusCode >= 500) return 'error'
  if (statusCode >= 400) return 'warn'
  return 'info'
}
