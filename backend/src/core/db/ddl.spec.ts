import { DatabaseError } from 'pg'
import type { Pool } from 'pg'
import { isConcurrentDdlRace, runIdempotentDdl } from './ddl'

function pgError(code: string, message = 'boom'): DatabaseError {
  const error = new DatabaseError(message, 0, 'error')
  error.code = code
  return error
}

function poolThatThrows(error: unknown): Pool {
  return { query: jest.fn().mockRejectedValue(error) } as unknown as Pool
}

describe('runIdempotentDdl', () => {
  // The observed CI failure: two Jest workers bootstrapping the same module against one database,
  // `create unique index if not exists` → duplicate key on pg_class_relname_nsp_index.
  it('swallows the catalog race codes, because the object exists either way', async () => {
    for (const code of ['23505', '42P07', '42710', '42701']) {
      await expect(
        runIdempotentDdl(poolThatThrows(pgError(code)), 'create table if not exists t ()'),
      ).resolves.toBeUndefined()
    }
  })

  // The other 23505: `create unique index` reporting that the DATA is not unique. The index does NOT
  // exist afterwards, so swallowing this would retire a constraint the caller documents as
  // database-enforced (users_email_lower, workflow_descriptor_one_active, job_run_active_ticket_repo)
  // and let the bootstrap report success. Told apart by the message, not by the code.
  it('still fails when the data refuses a unique index, which is 23505 as well', async () => {
    const refused = pgError(
      '23505',
      'could not create unique index "users_email_lower"\nDETAIL:  Key (lower(email))=(a@b.de) is duplicated.',
    )
    await expect(
      runIdempotentDdl(
        poolThatThrows(refused),
        'create unique index if not exists users_email_lower on users (lower(email))',
      ),
    ).rejects.toThrow('could not create unique index')
    expect(isConcurrentDdlRace(refused)).toBe(false)
  })

  // The catalog race carries the same code and must stay swallowed, so the two messages are pinned
  // against each other rather than one of them alone.
  it('tells the catalog collision apart from the data conflict', () => {
    expect(
      isConcurrentDdlRace(
        pgError(
          '23505',
          'duplicate key value violates unique constraint "pg_class_relname_nsp_index"',
        ),
      ),
    ).toBe(true)
  })

  it('still fails on any other database error', async () => {
    await expect(
      runIdempotentDdl(poolThatThrows(pgError('42601')), 'creat tabl t'),
    ).rejects.toThrow('boom')
  })

  it('still fails on a non-database error, so a broken pool is not hidden', async () => {
    await expect(
      runIdempotentDdl(poolThatThrows(new Error('ECONNREFUSED')), 'select 1'),
    ).rejects.toThrow('ECONNREFUSED')
    expect(isConcurrentDdlRace(new Error('ECONNREFUSED'))).toBe(false)
  })

  it('passes the statement through untouched on the happy path', async () => {
    const pool = { query: jest.fn().mockResolvedValue({ rowCount: 0 }) } as unknown as Pool
    await runIdempotentDdl(pool, 'create table if not exists t ()')
    expect(pool.query).toHaveBeenCalledWith('create table if not exists t ()')
  })
})
