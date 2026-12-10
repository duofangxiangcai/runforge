import { InternalTicketStore } from './internal-ticket.store'

// An id past the bigint column's range can name no ticket: not found, never a Postgres range error.
describe('InternalTicketStore ids out of range (no database)', () => {
  const queried: unknown[][] = []
  const pool = {
    query: async (...args: unknown[]) => {
      queried.push(args)
      return { rows: [] }
    },
  }
  const store = new InternalTicketStore(pool as never)

  it('answers not found for a seq beyond bigint without querying', async () => {
    queried.length = 0
    await expect(store.get('9223372036854775808')).resolves.toBeNull()
    await expect(store.get('99999999999999999999999')).resolves.toBeNull()
    await expect(store.comments('9223372036854775808')).resolves.toEqual([])
    await expect(store.readAttachment('1', '9223372036854775808')).resolves.toBeNull()
    expect(queried).toHaveLength(0)
  })

  // The tables are created on the first call that reaches the database, and only then.
  it('creates the tables on first use, once', async () => {
    queried.length = 0
    await store.get('1')
    const ddl = queried.filter(([sql]) => /^create /.test(String(sql)))
    expect(ddl.length).toBeGreaterThan(0)
    queried.length = 0
    await store.get('2')
    expect(queried).toHaveLength(1)
  })

  it('still queries the largest bigint', async () => {
    await store.get('1')
    queried.length = 0
    await store.get('9223372036854775807')
    expect(queried).toHaveLength(1)
  })
})
