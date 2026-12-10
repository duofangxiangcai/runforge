import type { Pool } from 'pg'
import { describeDb, pgTestHarness } from '../core/testing/pg-test-harness'
import { NotificationMessageRepo } from './notification-message.repo'
import { ensureNotificationTables } from './notification.tables'

// Connection convention copied verbatim from approval.repo.pg.spec.ts. A private schema, not the
// shared one: jest runs specs as parallel workers, and two specs creating tables of the same name
// on one database fail intermittently in a way that reproduces only under particular run orders.
// `options` is attached to the connection parameters rather than sent as `set search_path`, because
// a pool opens several connections and a statement only takes on the one you happened to get.
const SCHEMA = 'notification_message_repo_spec'
const db = pgTestHarness({ schema: SCHEMA })

describeDb('NotificationMessageRepo', () => {
  let pool: Pool
  let repo: NotificationMessageRepo

  beforeAll(async () => {
    await db.setup()
    pool = db.pool
    await ensureNotificationTables(pool)
    repo = new NotificationMessageRepo(pool)
  })
  beforeEach(async () => {
    await pool.query('delete from notification')
    const { rows } = await pool.query<{ id: string }>(
      `insert into notification (kind, dedupe_key, audience, subject, link)
       values ('approval.overdue', 'k-' || gen_random_uuid(), '{"kind":"everyone"}',
               '{"title":"Approval overdue","summary":"v-9"}', '/manual-tasks?id=v-9')
       returning id`,
    )
    await repo.create({ notificationId: rows[0].id, subscriberId: '1' })
  })
  afterAll(async () => {
    await db.teardown()
  })

  const only = async () => (await repo.list('1', { limit: 10 })).items[0]

  it('starts unseen and unread', async () => {
    const m = await only()
    expect(m.seen).toBe(false)
    expect(m.read).toBe(false)
  })

  it('marks seen without marking read', async () => {
    const m = await only()
    await repo.markSeen('1', [m.id], '2026-09-20T10:00:00.000Z')

    const after = await only()
    expect(after.seen).toBe(true)
    expect(after.read).toBe(false)
    expect(await repo.count('1', '2026-09-20T10:00:00.000Z')).toEqual({ unseen: 0, unread: 1 })
  })

  it('keeps the first sighting when seen again', async () => {
    const m = await only()
    await repo.markSeen('1', [m.id], '2026-09-20T10:00:00.000Z')
    await repo.markSeen('1', [m.id], '2026-09-20T12:00:00.000Z')

    const after = await only()
    expect(after.firstSeenAt).toBe('2026-09-20T10:00:00.000Z')
    expect(after.lastSeenAt).toBe('2026-09-20T12:00:00.000Z')
    // "Did anyone see this in time" is a question about the first sighting.
  })

  it('un-reading leaves the item seen', async () => {
    const m = await only()
    await repo.markSeen('1', [m.id], '2026-09-20T10:00:00.000Z')
    await repo.markRead('1', [m.id], '2026-09-20T10:05:00.000Z')
    await repo.markUnread('1', m.id)

    const after = await only()
    expect(after.read).toBe(false)
    expect(after.seen).toBe(true)
    expect(after.lastReadAt).toBeNull()
  })

  it('archiving also marks read, and is reversible', async () => {
    const m = await only()
    await repo.archive('1', [m.id], '2026-09-20T10:00:00.000Z')

    expect((await repo.list('1', { limit: 10 })).items).toHaveLength(0)
    const archived = (await repo.list('1', { limit: 10, archived: true })).items[0]
    expect(archived.read).toBe(true)

    await repo.unarchive('1', m.id)
    expect((await repo.list('1', { limit: 10 })).items).toHaveLength(1)
  })

  it('hides a snoozed item from both the list and the counts until it expires', async () => {
    const m = await only()
    await repo.snooze('1', m.id, '2026-09-21T09:00:00.000Z')

    expect(
      (await repo.list('1', { limit: 10, now: '2026-09-20T10:00:00.000Z' })).items,
    ).toHaveLength(0)
    expect(await repo.count('1', '2026-09-20T10:00:00.000Z')).toEqual({ unseen: 0, unread: 0 })

    expect(
      (await repo.list('1', { limit: 10, now: '2026-09-21T09:01:00.000Z' })).items,
    ).toHaveLength(1)
    expect(await repo.count('1', '2026-09-21T09:01:00.000Z')).toEqual({ unseen: 1, unread: 1 })
    // No timer runs. It returns because a later query stops excluding it.
  })

  it('archives everything read and leaves the rest alone', async () => {
    const m = await only()
    await repo.markRead('1', [m.id], '2026-09-20T10:00:00.000Z')
    const { rows } = await pool.query<{ id: string }>(
      `insert into notification (kind, dedupe_key, audience, subject, link)
       values ('approval.overdue', 'k2-' || gen_random_uuid(), '{"kind":"everyone"}',
               '{"title":"Second","summary":"s"}', null)
       returning id`,
    )
    await repo.create({ notificationId: rows[0].id, subscriberId: '1' })

    expect(await repo.archiveRead('1', '2026-09-20T10:01:00.000Z')).toBe(1)
    expect((await repo.list('1', { limit: 10 })).items).toHaveLength(1)
  })

  it('never returns or touches somebody else notifications', async () => {
    const m = await only()
    expect((await repo.list('2', { limit: 10 })).items).toHaveLength(0)
    await expect(repo.markUnread('2', m.id)).rejects.toThrow(/not found/i)
    // Not "forbidden": 403 would confirm that the notification exists.
  })

  it('nextSnoozeExpiry returns the earliest future snooze, else null', async () => {
    const m = await only()
    expect(await repo.nextSnoozeExpiry('1', '2026-09-21T08:00:00.000Z')).toBeNull()
    await repo.snooze('1', m.id, '2026-09-21T09:00:00.000Z')
    expect(await repo.nextSnoozeExpiry('1', '2026-09-21T08:00:00.000Z')).toBe(
      '2026-09-21T09:00:00.000Z',
    )
    expect(await repo.nextSnoozeExpiry('1', '2026-09-21T09:00:00.000Z')).toBeNull()
    expect(await repo.nextSnoozeExpiry('2', '2026-09-21T08:00:00.000Z')).toBeNull()
  })
})
