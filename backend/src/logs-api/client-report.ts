import type { Logger } from '@nestjs/common'
import { z } from 'zod'

// What the browser reporter sends (frontend/src/logs/errorReporter.ts): same field names and limits.
const ClientReportSchema = z.object({
  kind: z.enum(['vue-error', 'window-error', 'unhandledrejection', 'api-error']),
  message: z.string().max(2000),
  stack: z.string().max(8000).optional(),
  route: z.string().max(500),
  requestId: z.uuid().optional(),
  status: z.number().int().optional(),
  at: z.string().max(100),
})

export type ClientReport = z.infer<typeof ClientReportSchema>

export const ClientReportBody = z.object({ reports: z.array(ClientReportSchema).min(1).max(20) })

/**
 * One line per report. The request's own `reqId` stays pino-http's; the browser's id is
 * `client.requestId`. The user is only the `userRef` the auth guard bound to the context.
 */
export function logClientReport(
  logger: Logger,
  report: ClientReport,
  userAgent: string | undefined,
): void {
  const fields = {
    source: 'client',
    client: {
      kind: report.kind,
      route: report.route,
      userAgent,
      requestId: report.requestId,
      status: report.status,
      stack: report.stack,
      at: report.at,
    },
  }
  if (report.kind === 'api-error') logger.warn(fields, report.message)
  else logger.error(fields, report.message)
}
