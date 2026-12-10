import { Logger, ServiceUnavailableException } from '@nestjs/common'
import type { Pool } from 'pg'
import { HealthController } from './health.controller'

describe('HealthController.db', () => {
  it('answers ok when the database answers', async () => {
    const pool = { query: jest.fn(async () => ({ rows: [{ '?column?': 1 }] })) }
    await expect(new HealthController(pool as unknown as Pool).db()).resolves.toEqual({
      status: 'ok',
    })
  })

  // The route is public. A pg error can carry the host, the user and the database name, so it goes
  // to the log and never to the caller; and a 200 over a dead database reads as healthy to anything
  // that checks the status code.
  it('answers 503 with a generic message and logs the driver error', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
    try {
      const pool = {
        query: jest.fn(async () => {
          throw new Error('connect ECONNREFUSED pg15server2:5432 user "example"')
        }),
      }
      const err = (await new HealthController(pool as unknown as Pool)
        .db()
        .catch((e: unknown) => e)) as ServiceUnavailableException

      expect(err).toBeInstanceOf(ServiceUnavailableException)
      expect(JSON.stringify(err.getResponse())).not.toContain('pg15server2')
      expect(err.getResponse()).toEqual({ status: 'error', message: 'database check failed' })
      expect(error).toHaveBeenCalledWith(expect.stringContaining('ECONNREFUSED'))
    } finally {
      error.mockRestore()
    }
  })
})
