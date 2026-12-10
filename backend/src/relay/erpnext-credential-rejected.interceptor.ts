import {
  BadRequestException,
  Injectable,
  ServiceUnavailableException,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common'
import { catchError, type Observable } from 'rxjs'
import { FrappeStatusError } from '../core/connectors/frappe'

// The `code` of the refusal for a user whose stored ERPNext credential ERPNext no longer accepts (an
// expired or regenerated API key). Like the missing credential, only the user can fix it, in Settings,
// so a page names that cause instead of a bare server error.
export const ERPNEXT_CREDENTIAL_REJECTED_CODE = 'erpnext-credential-rejected'

// What a client is told to wait when ERPNext is too busy: the local request limiter refused (a 429 that
// was never sent, see http-frappe-rest-client.ts) or ERPNext itself answered 429. Seconds.
const BUSY_RETRY_AFTER_SECONDS = 30

// ERPNext answers 401 when the acting user's credential is refused. Unhandled, that reached the
// browser as a 500 with no hint at the cause. Passing the 401 on is no better: to the browser a 401
// means its Workbench session ended, and it signs the user out. So it becomes a 400 with its own code,
// the shape the missing credential already has (frappe-client.factory.ts). Every other failure,
// ERPNext's 403 for a permission the user lacks among them, stays as it was.
@Injectable()
export class ErpnextCredentialRejectedInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(
      catchError((error: unknown) => {
        if (error instanceof FrappeStatusError && error.status === 401) {
          throw new BadRequestException({
            statusCode: 400,
            message: 'ERPNext refused the stored credential: renew it in Settings',
            error: 'Bad Request',
            code: ERPNEXT_CREDENTIAL_REJECTED_CODE,
          })
        }
        // Both kinds of 429 are the same condition to a caller: busy, try again shortly. A 503 with
        // Retry-After says so, where the unhandled error was a bare 500 on every relay route.
        if (error instanceof FrappeStatusError && error.status === 429) {
          context
            .switchToHttp()
            .getResponse<{ setHeader(n: string, v: string): void }>()
            .setHeader('Retry-After', String(BUSY_RETRY_AFTER_SECONDS))
          throw new ServiceUnavailableException(error.message)
        }
        throw error
      }),
    )
  }
}
