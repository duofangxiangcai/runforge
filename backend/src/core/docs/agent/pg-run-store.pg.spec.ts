import type { Pool } from 'pg'
import { pgTestHarness } from '../../testing/pg-test-harness'
import { PostgresRunStore } from './pg-run-store'
import type { PendingQuestion } from './pending-question'
import type { RamificationsReport } from './ramifications'
import { UnknownRunError, type HeldAnswer, type RunRecord } from './run-store'

// Real Postgres, for the reason `pg-draft-store.pg.spec.ts` gives: what this store is is the SQL.
// The merge that keeps every field the request carried, the two keys `resume` has to REMOVE rather
// than null out, and the row that has to come back to a store built after a restart are all
// properties of the statements, and a fake pool with no SQL engine would assert them about itself.

const SCHEMA = 'doc_agent_run_store_spec'
const db = pgTestHarness({ schema: SCHEMA })

const PERSON = 'malte'
const OPENER = 'documentation-agent'
const WIKI = 'general-wiki'
const T0 = 1_770_000_000_000

const opened = {
  caller: 'page' as const,
  requestedBy: PERSON,
  openedBy: OPENER,
  wiki: WIKI,
  userPrompt: 'document the deploy step',
}

const REPORT: RamificationsReport = {
  id: 'report-1',
  topic: 'the deploy step',
  locations: [{ documentId: 'wiki:general-wiki/deploy', title: 'Deploy', foundBy: 'search' }],
  consequences: [{ path: 'deploy.md', cost: 'the runbook loses its only rollback note' }],
  rendered: 'Removing the deploy step takes the rollback note with it.',
}

const SUPPLIED = 'The deploy step runs in CI since March.'

const ANSWERED: HeldAnswer = {
  // The handle the follow-up names to take the offer up. The store records it and reads nothing
  // out of it: which answer a "yes" belongs to is the service question (`answerIdOf`).
  id: 'a1b2c3',
  answer: 'The deploy step runs in CI and nobody triggers it by hand.',
  citations: [
    {
      documentId: 'wiki:general-wiki/deploy.md',
      anchor: 'ci',
      label: 'The deploy step',
      marker: 1,
    },
  ],
}

const askedFor = (question: string): PendingQuestion => ({
  question,
  candidates: [
    { system: 'sampleapp-b2c', why: 'the B2C deploy step' },
    { system: 'sampleapp-pca', why: 'the PCA deploy step' },
  ],
})

describe('PostgresRunStore', () => {
  let pool: Pool
  let issued = 0

  // Deterministic run ids, so an assertion can name one, and a fresh one per store so two tests
  // never write the same row.
  const storeAt = (now: () => number = () => T0) =>
    new PostgresRunStore(pool, { now, newRunId: () => `run-${(issued += 1)}` })

  beforeAll(async () => {
    await db.setup()
    if (!db.ok) return
    pool = db.pool
    await storeAt().ensureTables()
  })

  afterAll(async () => {
    await db.teardown()
  })

  it('ensureTables runs twice without complaining, the way a second instance starting does', async () => {
    if (!db.ok) return
    await expect(storeAt().ensureTables()).resolves.toBeUndefined()
  })

  it('opens a run that carries both names, because they are two different parties', async () => {
    if (!db.ok) return
    const runs = storeAt()
    const record = await runs.openRun(opened)
    expect(record).toEqual<RunRecord>({
      run: record.run,
      caller: 'page',
      requestedBy: PERSON,
      openedBy: OPENER,
      wiki: WIKI,
      userPrompt: 'document the deploy step',
      createdAt: new Date(T0).toISOString(),
      touchedAtMs: T0,
    })
    expect(await runs.run(record.run)).toEqual(record)
  })

  it('holds a verdict the user gave and no key at all when they gave none', async () => {
    if (!db.ok) return
    const runs = storeAt()
    const graded = await runs.openRun({ ...opened, verdict: 'too-long' })
    const plain = await runs.openRun(opened)
    expect((await runs.run(graded.run))?.verdict).toBe('too-long')
    expect(await runs.run(plain.run)).not.toHaveProperty('verdict')
  })

  it('answers undefined for a run nobody opened, rather than refusing', async () => {
    if (!db.ok) return
    expect(await storeAt().run('never-opened')).toBeUndefined()
  })

  it('records the question and, on the answer, clears it while keeping what was named', async () => {
    if (!db.ok) return
    const runs = storeAt()
    const record = await runs.openRun(opened)
    const asked = askedFor('Which system do you mean?')
    expect(await runs.awaitAnswer(record.run, asked)).toMatchObject({
      question: asked.question,
      pending: asked,
    })
    const resumed = await runs.resume(record.run, 'sampleapp-b2c')
    expect(resumed.system).toBe('sampleapp-b2c')
    // Gone, not nulled: a key set to null would be a third state the readers of `question` do not
    // have, and the run would look like one with an open question forever.
    expect(resumed).not.toHaveProperty('question')
    expect(resumed).not.toHaveProperty('pending')
    expect(await runs.run(record.run)).toEqual(resumed)
  })

  it('resumes without a system when the answer named none, and keeps the run otherwise whole', async () => {
    if (!db.ok) return
    const runs = storeAt()
    const record = await runs.openRun(opened)
    await runs.awaitAnswer(record.run, askedFor('Which system do you mean?'))
    const resumed = await runs.resume(record.run)
    expect(resumed).not.toHaveProperty('system')
    expect(resumed.userPrompt).toBe('document the deploy step')
  })

  it('holds the draft as the PAIR, which is the identity the second call names', async () => {
    if (!db.ok) return
    const runs = storeAt()
    const record = await runs.openRun(opened)
    const held = await runs.holdDraft(record.run, { chain: 'chain-1', id: 'draft-1' })
    expect(held.draft).toEqual({ chain: 'chain-1', id: 'draft-1' })
    expect((await runs.run(record.run))?.draft).toEqual({ chain: 'chain-1', id: 'draft-1' })
  })

  it('holds the removal report between the call that emits it and the one that acknowledges it', async () => {
    if (!db.ok) return
    const runs = storeAt()
    const record = await runs.openRun(opened)
    expect((await runs.holdReport(record.run, REPORT)).report).toEqual(REPORT)
    expect((await runs.run(record.run))?.report).toEqual(REPORT)
  })

  // The material the person handed over, held across the pause rather than asked for again. The key
  // has to be ABSENT when they supplied nothing, because `routeRequest` reads its presence as the
  // switch between two lanes, and jsonb is where a null would quietly become a third state.
  it('holds the material the first call supplied, and no key when there was none', async () => {
    if (!db.ok) return
    const runs = storeAt()
    const handed = await runs.openRun({ ...opened, supplied: SUPPLIED })
    const bare = await runs.openRun(opened)
    expect((await runs.run(handed.run))?.supplied).toBe(SUPPLIED)
    expect(await runs.run(bare.run)).not.toHaveProperty('supplied')
  })

  // The answer of `UC-DOCAG-7`, held between the call that gave it and the call that takes up its
  // offer to document it. The citations travel with the text: they are what the answer is grounded
  // in, and the draft the follow-up produces has to be able to cite them back.
  it('holds the answer and its citations the follow-up drafts from', async () => {
    if (!db.ok) return
    const runs = storeAt()
    const record = await runs.openRun(opened)
    expect((await runs.holdAnswer(record.run, ANSWERED)).answered).toEqual(ANSWERED)
    expect((await runs.run(record.run))?.answered).toEqual(ANSWERED)
  })

  // The reason this implementation exists, for the answer lane's offer: the offer is a sentence
  // about a LATER call, and a restart between the two is exactly the case an in-process map cannot
  // serve. A follow-up that found no answer would refuse rather than draft, so the person would be
  // told to send their request again after the agent had already offered to write it.
  it('hands the held answer to a store built after a restart', async () => {
    if (!db.ok) return
    const before = storeAt()
    const record = await before.openRun(opened)
    await before.holdAnswer(record.run, ANSWERED)
    expect((await storeAt().run(record.run))?.answered).toEqual(ANSWERED)
  })

  it('keeps every earlier field when a later write lands, because a write merges', async () => {
    if (!db.ok) return
    // The answer of `UC-DOCAG-3` continues THIS request, so a write that replaced the record would
    // resume a run that had quietly lost what the person said.
    const runs = storeAt()
    const record = await runs.openRun({ ...opened, verdict: 'too-long', supplied: SUPPLIED })
    await runs.awaitAnswer(record.run, askedFor('Which system do you mean?'))
    await runs.holdReport(record.run, REPORT)
    await runs.resume(record.run, 'sampleapp-b2c')
    const held = await runs.holdDraft(record.run, { chain: 'chain-1', id: 'draft-1' })
    expect(held).toMatchObject({
      caller: 'page',
      requestedBy: PERSON,
      openedBy: OPENER,
      wiki: WIKI,
      userPrompt: 'document the deploy step',
      verdict: 'too-long',
      // The material the first call carried, still there after the question was asked and answered.
      // That is what the merge is for: the answer of `UC-DOCAG-3` continues THIS request, and the
      // lane it takes is decided by this field.
      supplied: SUPPLIED,
      system: 'sampleapp-b2c',
      report: REPORT,
      draft: { chain: 'chain-1', id: 'draft-1' },
      createdAt: new Date(T0).toISOString(),
    })
  })

  it('touches the quiet clock on every write, so a run being worked on never looks abandoned', async () => {
    if (!db.ok) return
    let clock = T0
    const runs = storeAt(() => clock)
    const record = await runs.openRun(opened)
    expect(record.touchedAtMs).toBe(T0)
    clock = T0 + 5_000
    expect((await runs.holdDraft(record.run, { chain: 'c', id: 'd' })).touchedAtMs).toBe(T0 + 5_000)
    clock = T0 + 9_000
    expect((await runs.awaitAnswer(record.run, askedFor('which?'))).touchedAtMs).toBe(T0 + 9_000)
    clock = T0 + 11_000
    expect((await runs.resume(record.run)).touchedAtMs).toBe(T0 + 11_000)
    clock = T0 + 13_000
    expect((await runs.holdReport(record.run, REPORT)).touchedAtMs).toBe(T0 + 13_000)
    clock = T0 + 17_000
    expect((await runs.holdAnswer(record.run, ANSWERED)).touchedAtMs).toBe(T0 + 17_000)
    // `createdAt` is the same instant as the FIRST touch and never moves with the others.
    expect((await runs.run(record.run))?.createdAt).toBe(new Date(T0).toISOString())
  })

  it('refuses every write against a run nobody opened', async () => {
    if (!db.ok) return
    const runs = storeAt()
    await expect(runs.holdDraft('never-opened', { chain: 'c', id: 'd' })).rejects.toBeInstanceOf(
      UnknownRunError,
    )
    await expect(runs.awaitAnswer('never-opened', askedFor('which?'))).rejects.toBeInstanceOf(
      UnknownRunError,
    )
    await expect(runs.resume('never-opened')).rejects.toBeInstanceOf(UnknownRunError)
    await expect(runs.holdReport('never-opened', REPORT)).rejects.toBeInstanceOf(UnknownRunError)
    await expect(runs.holdAnswer('never-opened', ANSWERED)).rejects.toBeInstanceOf(UnknownRunError)
  })

  it('lists the runs it still holds and forgets a closed one, twice without complaining', async () => {
    if (!db.ok) return
    const runs = storeAt()
    const mine = await runs.openRun(opened)
    const yours = await runs.openRun({ ...opened, requestedBy: 'ines' })
    const live = (await runs.live()).map((held) => held.run)
    expect(live).toEqual(expect.arrayContaining([mine.run, yours.run]))
    await runs.close(mine.run)
    expect((await runs.live()).map((held) => held.run)).not.toContain(mine.run)
    expect(await runs.run(mine.run)).toBeUndefined()
    await expect(runs.close(mine.run)).resolves.toBeUndefined()
    await expect(runs.close('never-opened')).resolves.toBeUndefined()
  })

  it('hands a run opened before a restart to the store that comes after it', async () => {
    if (!db.ok) return
    // The point of this implementation: `UC-KNOW-10`'s identity has to survive between two calls,
    // and a restart between them is the case an in-process map cannot serve.
    const before = storeAt()
    const record = await before.openRun(opened)
    await before.holdDraft(record.run, { chain: 'chain-1', id: 'draft-1' })

    const after = storeAt()
    expect(await after.run(record.run)).toMatchObject({
      requestedBy: PERSON,
      openedBy: OPENER,
      userPrompt: 'document the deploy step',
      draft: { chain: 'chain-1', id: 'draft-1' },
    })
  })
})
