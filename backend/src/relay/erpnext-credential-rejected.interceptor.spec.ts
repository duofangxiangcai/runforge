import {
  BadRequestException,
  ServiceUnavailableException,
  type CallHandler,
  type ExecutionContext,
} from '@nestjs/common'
import { firstValueFrom, of, throwError } from 'rxjs'
import { FrappeStatusError } from '../core/connectors/frappe'
import {
  ERPNEXT_CREDENTIAL_REJECTED_CODE,
  ErpnextCredentialRejectedInterceptor,
} from './erpnext-credential-rejected.interceptor'

const context = {} as ExecutionContext
const handler = (result: () => unknown): CallHandler => ({
  handle: () => {
    try {
      return of(result())
    } catch (e) {
      return throwError(() => e)
    }
  },
})
const failing = (error: unknown): CallHandler => ({ handle: () => throwError(() => error) })

async function run(next: CallHandler): Promise<unknown> {
  return firstValueFrom(new ErpnextCredentialRejectedInterceptor().intercept(context, next))
}

describe('ErpnextCredentialRejectedInterceptor', () => {
  it('passes an answer through', async () => {
    expect(await run(handler(() => ({ id: 'DECN-1' })))).toEqual({ id: 'DECN-1' })
  })

  it('turns ERPNext refusing the stored credential into a coded 400 the page can name', async () => {
    const error = await run(failing(new FrappeStatusError(401, 'ERPNext 401: Unauthorized'))).catch(
      (e: unknown) => e,
    )
    expect(error).toBeInstanceOf(BadRequestException)
    expect((error as BadRequestException).getResponse()).toMatchObject({
      statusCode: 400,
      code: ERPNEXT_CREDENTIAL_REJECTED_CODE,
    })
  })

  // A 401 to the browser would read as the Workbench session having ended and sign the user out.
  it('never answers 401 itself', async () => {
    const error = (await run(failing(new FrappeStatusError(401, 'x'))).catch(
      (e: unknown) => e,
    )) as BadRequestException
    expect(error.getStatus()).toBe(400)
  })

  it('leaves every other failure as it was, an ERPNext 403 included', async () => {
    const forbidden = new FrappeStatusError(403, 'ERPNext 403: Forbidden')
    await expect(run(failing(forbidden))).rejects.toBe(forbidden)
    const other = new Error('boom')
    await expect(run(failing(other))).rejects.toBe(other)
  })

  it('turns a 429, local or upstream, into a 503 with Retry-After', async () => {
    const setHeader = jest.fn()
    const ctx = { switchToHttp: () => ({ getResponse: () => ({ setHeader }) }) } as never
    const error = await firstValueFrom(
      new ErpnextCredentialRejectedInterceptor().intercept(
        ctx,
        failing(
          new FrappeStatusError(429, 'ERPNext 429: rate limit: no request slot within 30000ms'),
        ),
      ),
    ).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ServiceUnavailableException)
    expect(setHeader).toHaveBeenCalledWith('Retry-After', '30')
  })
})
