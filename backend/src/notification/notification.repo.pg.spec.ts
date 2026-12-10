import type { Pool } from 'pg'
import { describeDb, pgTestHarness } from '../core/testing/pg-test-harness'
import { CHANNEL_DELIVERY_SUBSCRIBER_ID } from './notification.model'
import { NotificationRepo } from './notification.repo'
import { ensureNotificationTables } from './notification.tables'
import type { NotificationEvent } from './notification.port'

// Connection convention copied verbatim from approval.repo.pg.spec.ts. A private schema, not the
// shared one: jest runs specs as parallel workers, and two specs creating tables of the same name
// on one database fail intermittently in a way that reproduces only under particular run orders.
// `options` is attached to the connection parameters rather than sent as `set search_path`, because
// a pool opens several connections and a statement only takes on the one you happened to get.
const SCHEMA = 'notification_repo_spec'
const db = pgTestHarness({ schema: SCHEMA })

const anEvent = (dedupeKey: string): NotificationEvent => ({
  kind: 'approval.overdue',
  dedupeKey,
  audience: { kind: 'principal', principal: 'user:alice' },
  subject: { title: 'Approval overdue', summary: 'Visit v-9 passed its deadline' },
  link: '/manual-tasks?id=v-9',
})

describeDb('NotificationRepo', () => {
  let pool: Pool
  let repo: NotificationRepo

  beforeAll(async () => {
    await db.setup()
    pool = db.pool
    await ensureNotificationTables(pool)
    repo = new NotificationRepo(pool)
  })
  beforeEach(async () => {
    await pool.query('delete from notification')
    await pool.query('delete from notification_execution_detail')
  })
  afterAll(async () => {
    await db.teardown()
  })

  it('writes one row per publish whatever the audience', async () => {
    await repo.publish({ ...anEvent('k1'), audience: { kind: 'everyone' } })
    const { rows } = await pool.query('select count(*)::int as n from notification')
    expect(rows[0].n).toBe(1)
  })

  it('treats a repeat of the same dedupe key as already done', async () => {
    expect(await repo.publish(anEvent('k1'))).toBe(true)
    expect(await repo.publish(anEvent('k1'))).toBe(false)
  })

  it('returns notifications that still have work to do', async () => {
    await repo.publish(anEvent('k1'))
    expect(await repo.claimDue('2026-09-20T10:00:00.000Z', 10)).toHaveLength(1)
  })

  it('stops returning a notification once every channel is terminal', async () => {
    await repo.publish(anEvent('k1'))
    const [row] = await repo.claimDue('2026-09-20T10:00:00.000Z', 10)
    await repo.createDelivery(row.id, '1', 'inbox')
    await repo.createDelivery(row.id, '1', 'teams')
    // Marks the drain's own "I have expanded this notification" step, without which claimDue's
    // first branch (expanded_at is null) would keep calling it due forever, regardless of channel
    // state.
    await repo.markExpanded(row.id)
    await repo.recordDelivered(row.id, '1', 'inbox')
    await repo.recordSkipped(row.id, '1', 'teams', 'preference')

    expect(await repo.claimDue('2026-09-20T10:00:00.000Z', 10)).toHaveLength(0)
  })

  // The read the drain needs to attempt only what is still pending. `claimDue` returns a
  // notification when ANY of its deliveries is due, so without this the drain re-runs every
  // recipient × channel on each retry pass and re-posts to Teams for everyone already sent.
  it('reports what has already been attempted, with each delivery own status per channel', async () => {
    await repo.publish(anEvent('k1'))
    const [row] = await repo.claimDue('2026-09-20T10:00:00.000Z', 10)
    await repo.createDelivery(row.id, '1', 'inbox')
    await repo.createDelivery(row.id, '2', 'inbox')
    await repo.createDelivery(row.id, CHANNEL_DELIVERY_SUBSCRIBER_ID, 'teams')
    await repo.recordDelivered(row.id, '1', 'inbox')
    await repo.recordFailure(
      row.id,
      CHANNEL_DELIVERY_SUBSCRIBER_ID,
      'teams',
      '2026-09-20T10:00:00.000Z',
      'flow down',
    )

    const deliveries = await repo.listDeliveries(row.id)

    // Code-point order, not `localeCompare`: the sentinel's leading `_` sorts before digits under
    // the default locale, which is a property of the collation rather than of the repository.
    expect([...deliveries].sort((a, b) => (a.subscriberId < b.subscriberId ? -1 : 1))).toEqual([
      { subscriberId: '1', channel: 'inbox', status: 'sent', nextAttemptAt: null },
      { subscriberId: '2', channel: 'inbox', status: 'pending', nextAttemptAt: null },
      // The channel-scoped row: one card per notification, filed under the sentinel rather than
      // under a person, so the unique key is what enforces "at most one". It is also the only row
      // here carrying a backoff: `nextAttemptAt` is the first failure's five minutes, and the drain
      // re-applies it per delivery, because claimDue brings the whole notification into a pass as
      // soon as ANY ONE of its deliveries is due.
      {
        subscriberId: CHANNEL_DELIVERY_SUBSCRIBER_ID,
        channel: 'teams',
        status: 'pending',
        nextAttemptAt: '2026-09-20T10:05:00.000Z',
      },
    ])
  })

  it('knows nothing about a notification that has never been expanded', async () => {
    await repo.publish(anEvent('k1'))
    const [row] = await repo.claimDue('2026-09-20T10:00:00.000Z', 10)
    expect(await repo.listDeliveries(row.id)).toEqual([])
  })

  it('backs a failed channel off instead of retrying it on the next pass', async () => {
    await repo.publish(anEvent('k1'))
    const [row] = await repo.claimDue('2026-09-20T10:00:00.000Z', 10)
    await repo.createDelivery(row.id, '1', 'teams')
    await repo.markExpanded(row.id)
    await repo.recordFailure(row.id, '1', 'teams', '2026-09-20T10:00:00.000Z', 'ECONNREFUSED')

    expect(await repo.claimDue('2026-09-20T10:00:10.000Z', 10)).toHaveLength(0)
    expect(await repo.claimDue('2026-09-20T11:00:00.000Z', 10)).toHaveLength(1)
  })

  it('gives up after six attempts instead of retrying for ever', async () => {
    await repo.publish(anEvent('k1'))
    const [row] = await repo.claimDue('2026-09-20T10:00:00.000Z', 10)
    await repo.createDelivery(row.id, '1', 'teams')
    for (let i = 0; i < 6; i += 1) {
      await repo.recordFailure(row.id, '1', 'teams', '2026-09-20T10:00:00.000Z', 'still down')
    }

    const { rows } = await pool.query<{ status: string }>(
      `select status from notification_delivery where notification_id = $1`,
      [row.id],
    )
    expect(rows[0].status).toBe('failed')
  })

  it('keeps the execution log after the delivery rows are pruned', async () => {
    await repo.publish(anEvent('k1'))
    const [row] = await repo.claimDue('2026-09-20T10:00:00.000Z', 10)
    await repo.createDelivery(row.id, '1', 'inbox')
    await repo.appendExecutionDetail({
      notificationId: row.id,
      subscriberId: '1',
      channel: 'inbox',
      status: 'success',
      detail: 'Delivered to the inbox',
    })
    await repo.recordDelivered(row.id, '1', 'inbox')

    await repo.pruneDeliveries('2026-09-30T00:00:00.000Z')

    const { rows } = await pool.query(
      'select count(*)::int as n from notification_execution_detail',
    )
    expect(rows[0].n).toBe(1)
    // The buffer is gone and the explanation is not. A system whose send buffer takes the reason
    // with it cannot be argued with.
  })

  it('does not resurrect a notification whose delivery rows were pruned after it was fully sent', async () => {
    // Without expanded_at, claimDue's "no delivery rows" branch cannot tell a notification that
    // was never expanded apart from one that was expanded, delivered, and later pruned. Left as
    // the old inference, this notification would look brand new again the moment its one delivery
    // row is pruned, and the drain would notify the recipient a second time — and again on every
    // prune interval after that, for ever.
    await repo.publish(anEvent('k1'))
    const [row] = await repo.claimDue('2026-09-20T10:00:00.000Z', 10)
    await repo.createDelivery(row.id, '1', 'inbox')
    await repo.recordDelivered(row.id, '1', 'inbox')
    await repo.markExpanded(row.id)

    await repo.pruneDeliveries('2026-09-30T00:00:00.000Z')

    expect(await repo.claimDue('2026-09-30T00:00:00.000Z', 10)).toHaveLength(0)
  })

  it('creates the partial index claimDue relies on', async () => {
    const { rows } = await pool.query(
      `select indexdef from pg_indexes
        where schemaname = current_schema() and indexname = 'notification_unexpanded'`,
    )
    expect(rows[0].indexdef).toMatch(/expanded_at IS NULL/)
  })

  it('pruneSettled deletes only old, expanded notifications with nothing pending or unread', async () => {
    const mk = async (key: string, expanded: boolean, age: string) => {
      await repo.publish(anEvent(key))
      const { rows } = await pool.query('select id from notification where dedupe_key = $1', [key])
      const id = rows[0].id as string
      await pool.query(
        `update notification set created_at = $2::timestamptz,
                expanded_at = case when $3::boolean then now() else null end where id = $1`,
        [id, age, expanded],
      )
      return id
    }
    const old = '2026-08-01T00:00:00Z'
    await mk('settled', true, old)
    await mk('unexpanded', false, old)
    await mk('recent', true, '2026-10-05T00:00:00Z')
    const pending = await mk('pending', true, old)
    await pool.query(
      `insert into notification_delivery (notification_id, subscriber_id, channel, status)
       values ($1, '1', 'inbox', 'pending')`,
      [pending],
    )
    const unread = await mk('unread', true, old)
    await pool.query(
      `insert into notification_message (notification_id, subscriber_id) values ($1, '1')`,
      [unread],
    )

    const removed = await repo.pruneSettled('2026-09-10T00:00:00Z')

    expect(removed).toBe(1)
    const { rows } = await pool.query('select dedupe_key from notification order by dedupe_key')
    expect(rows.map((r) => r.dedupe_key)).toEqual(['pending', 'recent', 'unexpanded', 'unread'])
  })
})
