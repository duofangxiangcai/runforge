import { Logger } from '@nestjs/common'
import type { Pool } from 'pg'
import { PostgresAiProviderRepository } from './postgres-ai-provider.repository'
import type { AiProvider } from './ai-provider.types'

const provider = (): AiProvider => ({
  id: 'p',
  displayName: 'P',
  providerType: 'claude',
  location: 'cloud',
  status: 'enabled',
  builtin: false,
  authRef: 'aiprovider/p',
  authKind: 'bearer',
  defaultModelId: 'm',
  models: [{ modelId: 'm', displayName: 'M', enabled: true }],
  tags: [],
  updatedAt: '2026-06-10T00:00:00Z',
  updatedBy: 'admin',
})

// A pooled client whose `query` fails for the statements named in `failOn`. The whole point of the
// transaction in `upsert` is what happens when one of them does, so the double is built around that
// rather than around the happy path.
function poolWhere(failOn: Record<string, Error>) {
  const issued: string[] = []
  let released = 0
  const client = {
    query: (sql: string) => {
      const statement = sql.trim().split(/\s+/)[0].toLowerCase()
      issued.push(statement)
      const failure = failOn[statement]
      return failure ? Promise.reject(failure) : Promise.resolve({ rows: [], rowCount: 0 })
    },
    release: () => {
      released++
    },
  }
  return {
    issued,
    releases: () => released,
    pool: { connect: () => Promise.resolve(client) } as unknown as Pool,
  }
}

describe('PostgresAiProviderRepository.upsert transaction handling', () => {
  it('commits and releases on the happy path', async () => {
    const { pool, issued, releases } = poolWhere({})
    await new PostgresAiProviderRepository(pool).upsert(provider())
    expect(issued[0]).toBe('begin')
    expect(issued).toContain('commit')
    expect(issued).not.toContain('rollback')
    expect(releases()).toBe(1)
  })

  it('rolls back and rethrows the original error when a statement fails', async () => {
    const { pool, issued, releases } = poolWhere({ insert: new Error('duplicate key') })
    await expect(new PostgresAiProviderRepository(pool).upsert(provider())).rejects.toThrow(
      'duplicate key',
    )
    expect(issued).toContain('rollback')
    expect(releases()).toBe(1)
  })

  // `await client.query('rollback')` sat unguarded inside the catch. When the rollback ITSELF
  // rejects — the connection died, the server went away, `begin` never opened a transaction — that
  // await threw and replaced the error on its way out. The caller then saw an unrelated
  // "Connection terminated" and the real cause, which is the only thing that explains why the write
  // failed, was gone. `AiProviderService.save` turns whatever comes out of here into the client's
  // 500 and its audit row, so this is the message an operator is left to debug from.
  describe('when the rollback itself fails', () => {
    const failBoth = () =>
      poolWhere({
        insert: new Error('duplicate key value violates unique constraint'),
        rollback: new Error('Connection terminated unexpectedly'),
      })

    it('rethrows the ORIGINAL error, not the rollback failure', async () => {
      const spy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
      try {
        const { pool } = failBoth()
        await expect(new PostgresAiProviderRepository(pool).upsert(provider())).rejects.toThrow(
          'duplicate key value violates unique constraint',
        )
      } finally {
        spy.mockRestore()
      }
    })

    it('reports the rollback failure rather than swallowing it', async () => {
      const spy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
      try {
        const { pool } = failBoth()
        await expect(new PostgresAiProviderRepository(pool).upsert(provider())).rejects.toThrow()
        expect(spy).toHaveBeenCalledTimes(1)
        expect(String(spy.mock.calls[0][0])).toContain('Connection terminated unexpectedly')
      } finally {
        spy.mockRestore()
      }
    })

    it('still releases the client', async () => {
      const spy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
      try {
        const { pool, releases } = failBoth()
        await expect(new PostgresAiProviderRepository(pool).upsert(provider())).rejects.toThrow()
        expect(releases()).toBe(1)
      } finally {
        spy.mockRestore()
      }
    })
  })
})
