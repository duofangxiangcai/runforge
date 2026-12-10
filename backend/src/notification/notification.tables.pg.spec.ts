import type { Pool } from 'pg'
import { describeDb, pgTestHarness } from '../core/testing/pg-test-harness'
import { ensureNotificationTables } from './notification.tables'

// Connection convention copied verbatim from approval.repo.pg.spec.ts. A private schema, not the
// shared one: jest runs specs as parallel workers, and two specs creating tables of the same name
// on one database fail intermittently in a way that reproduces only under particular run orders.
// `options` is attached to the connection parameters rather than sent as `set search_path`, because
// a pool opens several connections and a statement only takes on the one you happened to get.
const SCHEMA = 'notification_tables_spec'
const db = pgTestHarness({ schema: SCHEMA })

describeDb('notification tables', () => {
  let pool: Pool
  beforeAll(async () => {
    await db.setup()
    pool = db.pool
    await ensureNotificationTables(pool)
  })
  afterAll(async () => {
    await db.teardown()
  })

  const columnsOf = async (table: string): Promise<string[]> => {
    const { rows } = await pool.query<{ column_name: string }>(
      `select column_name from information_schema.columns
        where table_name = $1 order by column_name`,
      [table],
    )
    return rows.map((r) => r.column_name)
  }

  it('creates all five tables', async () => {
    const { rows } = await pool.query<{ table_name: string }>(
      // `table_schema = current_schema()` is not optional: without it the assertion also sees
      // same-named tables in every other schema on the test database and fails for reasons that
      // have nothing to do with this code.
      `select table_name from information_schema.tables
        where table_schema = current_schema() and table_name like 'notification%'`,
    )
    expect(rows.map((r) => r.table_name).sort()).toEqual([
      'notification',
      'notification_delivery',
      'notification_execution_detail',
      'notification_message',
      'notification_preference',
    ])
  })

  it('keeps seen and read as independent columns, each with its own timestamps', async () => {
    const cols = await columnsOf('notification_message')
    for (const c of ['seen', 'read', 'first_seen_at', 'last_seen_at', 'last_read_at']) {
      expect(cols).toContain(c)
    }
  })

  it('carries the fields no first-release feature uses yet', async () => {
    // Representing a concept costs a column. Discovering it later costs a hand-written migration in
    // a repository with no migration framework.
    const cols = await columnsOf('notification_message')
    for (const c of [
      'snoozed_until',
      'archived_at',
      'completed_at',
      'cta',
      'actor',
      'severity',
      'tags',
    ]) {
      expect(cols).toContain(c)
    }
  })

  it('refuses a second notification with the same dedupe key', async () => {
    await pool.query(`delete from notification where dedupe_key = 'dk-1'`)
    const insert = () =>
      pool.query(
        `insert into notification (kind, dedupe_key, audience, subject, link)
         values ('approval.overdue', 'dk-1', '{"kind":"everyone"}', '{"title":"t","summary":"s"}', null)`,
      )
    await insert()
    await expect(insert()).rejects.toThrow(/duplicate key/i)
  })

  it('allows one delivery per notification, subscriber and channel and no more', async () => {
    await pool.query(`delete from notification where dedupe_key = 'dk-2'`)
    const { rows } = await pool.query<{ id: string }>(
      `insert into notification (kind, dedupe_key, audience, subject, link)
       values ('approval.overdue', 'dk-2', '{"kind":"everyone"}', '{"title":"t","summary":"s"}', null)
       returning id`,
    )
    const add = () =>
      pool.query(
        `insert into notification_delivery (notification_id, subscriber_id, channel, status)
         values ($1, '7', 'inbox', 'pending')`,
        [rows[0].id],
      )
    await add()
    await expect(add()).rejects.toThrow(/duplicate key/i)
  })

  it('is idempotent', async () => {
    await expect(ensureNotificationTables(pool)).resolves.toBeUndefined()
  })
})
