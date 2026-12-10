import type { Pool } from 'pg'
import { pgTestHarness } from '../../testing/pg-test-harness'
import { PostgresAbandonNotices } from './pg-abandon-notice'

// Real Postgres, for the reason `pg-run-store.pg.spec.ts` gives: the upsert and the restart are
// properties of the SQL.
const db = pgTestHarness({ schema: 'doc_agent_abandon_notice_spec' })

const T0 = 1_770_000_000_000
const notice = (run: string, username: string) => ({
  run,
  username,
  wiki: 'general-wiki',
  reason: 'draft-unauthorized' as const,
  userPrompt: 'document the deploy step',
  chain: 'chain-1',
  draft: 'draft-1',
})

describe('PostgresAbandonNotices', () => {
  let pool: Pool
  let notices: PostgresAbandonNotices
  beforeAll(async () => {
    await db.setup()
    if (!db.ok) return
    pool = db.pool
    notices = new PostgresAbandonNotices(pool, { now: () => T0 })
    await notices.ensureTables()
  })
  afterAll(async () => {
    await db.teardown()
  })

  it('hands the notice to the person it names and to nobody else', async () => {
    if (!db.ok) return
    await notices.notify(notice('run-0', 'malte'))
    expect(await notices.inboxOf('malte')).toEqual([
      { ...notice('run-0', 'malte'), at: new Date(T0).toISOString() },
    ])
    expect(await notices.inboxOf('someone-else')).toEqual([])
  })

  it('keeps one entry per run when a sweep retries', async () => {
    if (!db.ok) return
    await notices.notify(notice('run-1', 'ana'))
    await notices.notify({ ...notice('run-1', 'ana'), reason: 'question-unanswered' })
    const inbox = await notices.inboxOf('ana')
    expect(inbox).toHaveLength(1)
    expect(inbox[0].reason).toBe('question-unanswered')
  })

  it('survives a restart: a store built later reads the same inbox', async () => {
    if (!db.ok) return
    await notices.notify(notice('run-2', 'ben'))
    const later = new PostgresAbandonNotices(pool)
    await later.ensureTables()
    expect((await later.inboxOf('ben')).map((n) => n.run)).toEqual(['run-2'])
  })

  it('publishes through the notification centre, keyed by the run', async () => {
    if (!db.ok) return
    const publish = jest.fn().mockResolvedValue(undefined)
    const withCentre = new PostgresAbandonNotices(pool, {
      now: () => T0,
      notifications: { publish } as never,
    })
    await withCentre.notify(notice('run-3', 'cy'))
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({ dedupeKey: 'docs.draft.abandoned:run-3' }),
    )
  })
})
