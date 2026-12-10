import type { PendingQuestion } from './pending-question'
import type { RamificationsReport } from './ramifications'
import { InMemoryRunStore, UnknownRunError, type HeldAnswer, type RunRecord } from './run-store'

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

// `PendingQuestion` is `pending-question.ts`'s (Task 8). The store only records it, so the fixture
// is built here by hand rather than through `pendingQuestionOf`: a store test that renders its own
// question would be testing the renderer.
const askedFor = (question: string): PendingQuestion => ({
  question,
  candidates: [
    { system: 'sampleapp-b2c', why: 'the B2C deploy step' },
    { system: 'sampleapp-pca', why: 'the PCA deploy step' },
  ],
})

const storeAt = (now: () => number): InMemoryRunStore =>
  new InMemoryRunStore({
    now,
    newRunId: (() => {
      let issued = 0
      return () => `run-${(issued += 1)}`
    })(),
  })

describe('InMemoryRunStore', () => {
  it('opens a run that carries both names, because they are two different parties', async () => {
    const runs = storeAt(() => T0)
    const record = await runs.openRun(opened)

    expect(record).toEqual<RunRecord>({
      run: 'run-1',
      caller: 'page',
      requestedBy: PERSON,
      openedBy: OPENER,
      wiki: WIKI,
      userPrompt: 'document the deploy step',
      createdAt: new Date(T0).toISOString(),
      touchedAtMs: T0,
    })
  })

  it('holds the pair the second call authorizes by, and never the id alone', async () => {
    const runs = storeAt(() => T0)
    const record = await runs.openRun(opened)
    const held = await runs.holdDraft(record.run, { chain: 'chain-1', id: 'draft-1' })

    expect(held.draft).toEqual({ chain: 'chain-1', id: 'draft-1' })
    expect((await runs.run(record.run))?.draft).toEqual({ chain: 'chain-1', id: 'draft-1' })
  })

  it('holds the removal report the second call acknowledges', async () => {
    const runs = storeAt(() => T0)
    const record = await runs.openRun(opened)
    const held = await runs.holdReport(record.run, REPORT)

    expect(held.report).toEqual(REPORT)
    expect((await runs.run(record.run))?.report?.id).toBe('report-1')
  })

  // The material the person handed over, held for the life of the pause. It is not an attachment to
  // the record: `routeRequest` reads its presence as the switch between drafting from what they
  // supplied and sending the request into the code, so a run that lost it resumes on another lane.
  it('holds the material the first call supplied, and no key when there was none', async () => {
    const runs = storeAt(() => T0)
    const handed = await runs.openRun({ ...opened, supplied: SUPPLIED })
    const bare = await runs.openRun(opened)

    expect(handed.supplied).toBe(SUPPLIED)
    expect((await runs.run(handed.run))?.supplied).toBe(SUPPLIED)
    expect(bare).not.toHaveProperty('supplied')
  })

  // The answer and its citations, between the call that gave them and the call that takes up the
  // offer to document them. The pair and never the text alone: the citations are what the answer is
  // grounded in, and a draft written without them cites nothing.
  it('holds the answer a later call asks to have documented, citations and all', async () => {
    const runs = storeAt(() => T0)
    const record = await runs.openRun(opened)

    const held = await runs.holdAnswer(record.run, ANSWERED)
    expect(held.answered).toEqual(ANSWERED)
    expect((await runs.run(record.run))?.answered).toEqual(ANSWERED)

    // A copy, like every other read: a caller editing the citations it got back would otherwise
    // change the material the follow-up draft is written from.
    const mine = await runs.run(record.run)
    mine!.answered!.citations[0].label = 'something else'
    expect((await runs.run(record.run))?.answered?.citations[0].label).toBe('The deploy step')
  })

  it('keeps one run across a question and its answer', async () => {
    const runs = storeAt(() => T0)
    const record = await runs.openRun(opened)

    const asked = await runs.awaitAnswer(
      record.run,
      askedFor('which deploy step, the B2C one or the PCA one?'),
    )
    expect(asked.run).toBe(record.run)
    expect(asked.question).toBe('which deploy step, the B2C one or the PCA one?')
    expect(asked.pending?.candidates).toHaveLength(2)

    const resumed = await runs.resume(record.run, 'the B2C one')
    expect(resumed.run).toBe(record.run)
    expect(resumed.question).toBeUndefined()
    // "When the user names one system / Then the agent continues the work on the named system": the
    // named system outlives the question it answered, otherwise the resumed run would route on the
    // ambiguous prompt again.
    expect(resumed.system).toBe('the B2C one')
    expect(resumed.userPrompt).toBe('document the deploy step')
  })

  it('moves the quiet clock on every write, because that clock is what the sweep reads', async () => {
    let now = T0
    const runs = storeAt(() => now)
    const record = await runs.openRun(opened)

    now = T0 + 60_000
    const asked = await runs.awaitAnswer(record.run, askedFor('which system?'))
    expect(asked.touchedAtMs).toBe(T0 + 60_000)
    // The creation time does not move with it: one is when the person asked, the other is how
    // long they have been silent.
    expect(asked.createdAt).toBe(new Date(T0).toISOString())
  })

  it('answers copies, so a caller editing what it got cannot change what the store holds', async () => {
    const runs = storeAt(() => T0)
    const record = await runs.openRun(opened)
    await runs.holdDraft(record.run, { chain: 'chain-1', id: 'draft-1' })

    const mine = await runs.run(record.run)
    if (!mine?.draft) throw new Error('unreachable')
    mine.draft.id = 'draft-99'

    expect((await runs.run(record.run))?.draft?.id).toBe('draft-1')
  })

  it('lists every run it still holds, and holds none after they close', async () => {
    const runs = storeAt(() => T0)
    const first = await runs.openRun(opened)
    const second = await runs.openRun(opened)

    expect((await runs.live()).map((r) => r.run)).toEqual([first.run, second.run])

    await runs.close(first.run)
    expect((await runs.live()).map((r) => r.run)).toEqual([second.run])
    expect(await runs.run(first.run)).toBeUndefined()
  })

  it('closes idempotently and does not refuse a run nobody opened', async () => {
    const runs = storeAt(() => T0)
    const record = await runs.openRun(opened)

    await runs.close(record.run)
    await expect(runs.close(record.run)).resolves.toBeUndefined()
    await expect(runs.close('never-opened')).resolves.toBeUndefined()
  })

  it('refuses a write on a run nobody opened', async () => {
    const runs = storeAt(() => T0)

    await expect(
      runs.awaitAnswer('never-opened', askedFor('which system?')),
    ).rejects.toBeInstanceOf(UnknownRunError)
    await expect(runs.holdDraft('never-opened', { chain: 'c', id: 'd' })).rejects.toBeInstanceOf(
      UnknownRunError,
    )
    await expect(runs.holdAnswer('never-opened', ANSWERED)).rejects.toBeInstanceOf(UnknownRunError)
    await expect(runs.run('never-opened')).resolves.toBeUndefined()
  })
})
