// Cross-source plumbing for RelayService: the stand-in for the switched-off internal source, and the
// read that runs every configured source and tolerates all but a total failure.
import { NotFoundException, type Logger } from '@nestjs/common'
import { errorMessage } from '../core/util/error-message'
import type { TicketSource } from './relay-contract'
import type { SourceService } from './ticket-source'

export const INTERNAL_OFF = 'Internal tickets are switched off'

// Stands in for the internal source while it is switched off. Only sourceFor hands it out, so only
// the ticket-id methods reach it, and each of them rejects with the 404 the design names. `then` is
// left undefined so the stub is never mistaken for a promise by an await.
export const SWITCHED_OFF = new Proxy({} as SourceService, {
  get: (_target, prop) =>
    prop === 'then' ? undefined : () => Promise.reject(new NotFoundException(INTERNAL_OFF)),
})

// Run each source's read; a failure is logged and left out, unless every read failed.
export async function readEverySource<T>(
  logger: Logger,
  what: string,
  reads: Array<[TicketSource, () => Promise<T[]>]>,
): Promise<T[]> {
  const results = await Promise.allSettled(reads.map(([, read]) => read()))
  const failures = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
  if (failures.length === results.length) throw failures[0].reason
  return results.flatMap((r, i) => {
    if (r.status === 'fulfilled') return r.value
    logger.warn(
      `${what} read from ${reads[i][0]} failed, its tickets sit out this pass: ${errorMessage(r.reason)}`,
    )
    return []
  })
}
