import { Injectable } from '@nestjs/common'
import { ThrottlerGuard } from '@nestjs/throttler'
import type { AuthedRequest } from '../core/governance/auth.guard'

/** Counts per signed-in user, not per IP: the global AuthGuard has set `identity` by now. */
@Injectable()
export class ClientReportThrottleGuard extends ThrottlerGuard {
  protected override getTracker(req: Record<string, unknown>): Promise<string> {
    return Promise.resolve((req as AuthedRequest).identity?.username ?? 'anonymous')
  }
}
