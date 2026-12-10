import { ConflictException } from '@nestjs/common'

// The `modified` a caller read is the version its edit is based on. A mismatch with the stored one
// means somebody changed the ticket in between, so the write is refused (409) instead of silently
// overwriting theirs. Absent means the caller opted out of the check (server-side callers such as
// the workflow engine, which patch without having displayed the ticket).
export function assertNotStale(supplied: string | undefined, current: string, id: string): void {
  if (supplied !== undefined && supplied !== current) {
    throw new ConflictException(`Ticket ${id} was changed since it was read; reload and retry`)
  }
}
