import type { Pool } from 'pg'
import { pgTestHarness } from '../../core/testing/pg-test-harness'
import { InternalTicketStore } from './internal-ticket.store'

const db = pgTestHarness({ schema: 'internal_ticket_store_spec' })
const input = {
  subject: 'Login fails',
  description: 'details',
  direction: 'DE→CN',
  ticketType: 'Bug',
  requirementRef: '',
  repo: '',
  project: '',
  line: '',
}

describe('InternalTicketStore', () => {
  let store: InternalTicketStore
  beforeAll(async () => {
    await db.setup()
    if (!db.ok) return
    store = new InternalTicketStore(db.pool as Pool)
    await store.ensureTables()
  })
  afterAll(async () => {
    await db.teardown()
  })

  it('creates an Open ticket with a numeric seq and one activity row', async () => {
    if (!db.ok) return
    const t = await store.create('ann', input)
    expect(t.seq).toMatch(/^[1-9]\d*$/)
    expect(t.status).toBe('Open')
    expect(t.creator).toBe('ann')
    expect(t.modified).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}$/)
    const act = await store.activity(t.seq)
    expect(act.map((a) => [a.actor, a.action])).toEqual([['ann', 'created the ticket']])
  })

  it('gives five concurrent creates five distinct seqs', async () => {
    if (!db.ok) return
    const rows = await Promise.all([1, 2, 3, 4, 5].map((i) => store.create('u' + i, input)))
    expect(new Set(rows.map((r) => r.seq)).size).toBe(5)
  })

  it('writes one activity row per changed field', async () => {
    if (!db.ok) return
    const t = await store.create('ann', input)
    const u = await store.update('bob', t.seq, { subject: 'New', repo: 'g/r', ticketType: 'Bug' })
    expect(u.subject).toBe('New')
    const act = (await store.activity(t.seq)).slice(1)
    expect(act.map((a) => a.action)).toEqual(['set subject to New', 'set repo to g/r'])
    await store.update('bob', t.seq, { repo: '' })
    const last = (await store.activity(t.seq)).at(-1)
    expect(last?.action).toBe('cleared repo')
  })

  it('records a status change once and nothing for the same status', async () => {
    if (!db.ok) return
    const t = await store.create('ann', input)
    await store.setStatus('ann', t.seq, 'Open')
    expect(await store.activity(t.seq)).toHaveLength(1)
    await store.setStatus('ann', t.seq, 'In Dev')
    expect((await store.activity(t.seq)).at(-1)?.action).toBe('set status to In Dev')
  })

  it('writes the assignment sentence for a roster change', async () => {
    if (!db.ok) return
    const t = await store.create('ann', input)
    await store.setAssignees('ann', t.seq, ['a', 'b'])
    const r = await store.setAssignees('ann', t.seq, ['b', 'c'])
    expect(r.assignees.sort()).toEqual(['b', 'c'])
    expect((await store.activity(t.seq)).at(-1)?.action).toBe('assigned c & unassigned a')
    const n = (await store.activity(t.seq)).length
    await store.setAssignees('ann', t.seq, ['c', 'b'])
    expect(await store.activity(t.seq)).toHaveLength(n)
  })

  it('rejects a status outside the six', async () => {
    if (!db.ok) return
    const t = await store.create('ann', input)
    await expect(store.setStatus('ann', t.seq, 'Weird')).rejects.toThrow()
  })

  it('answers unknown seq with null or NotFound', async () => {
    if (!db.ok) return
    expect(await store.get('999999999')).toBeNull()
    await expect(store.setStatus('ann', '999999999', 'Done')).rejects.toThrow(/not found/i)
  })

  it('round-trips attachments and refuses another ticket id', async () => {
    if (!db.ok) return
    const a = await store.create('ann', input)
    const b = await store.create('ann', input)
    const bytes = new Uint8Array([0, 1, 2, 250, 255])
    const meta = await store.addAttachment('ann', a.seq, {
      fileName: 'x.bin',
      size: bytes.length,
      content: bytes,
      contentType: 'application/octet-stream',
    })
    expect((await store.attachments(a.seq)).map((m) => m.id)).toEqual([meta.id])
    const got = await store.readAttachment(a.seq, meta.id)
    expect(Array.from(got?.content ?? [])).toEqual(Array.from(bytes))
    expect(got?.fileName).toBe('x.bin')
    expect(await store.readAttachment(b.seq, meta.id)).toBeNull()
    await expect(
      store.addAttachment('ann', a.seq, { fileName: 'run.exe', size: 1, content: bytes }),
    ).rejects.toThrow()
  })

  it('keeps comment attachments off the ticket-level list', async () => {
    if (!db.ok) return
    const t = await store.create('ann', input)
    const c = await store.addComment('bob', t.seq, 'see file')
    const meta = await store.addAttachment(
      'bob',
      t.seq,
      { fileName: 'l.txt', size: 1, content: new Uint8Array([65]) },
      c.id,
    )
    expect(meta.commentId).toBe(c.id)
    expect(await store.attachments(t.seq)).toEqual([])
    const [row] = await store.comments(t.seq)
    expect(row.text).toBe('see file')
    expect(row.attachments.map((x) => x.id)).toEqual([meta.id])
  })

  it('reads the comments of one UTC day with their subject, newest first', async () => {
    if (!db.ok) return
    const t = await store.create('ann', { ...input, subject: 'Day subject' })
    await store.addComment('bob', t.seq, 'first')
    await store.addComment('cy', t.seq, 'second')
    const today = new Date().toISOString().slice(0, 10)
    const rows = (await store.commentsOnDay(today)).filter((r) => r.seq === t.seq)
    expect(rows.map((r) => [r.subject, r.author, r.text])).toEqual([
      ['Day subject', 'cy', 'second'],
      ['Day subject', 'bob', 'first'],
    ])
    expect(rows[0].at.startsWith(today)).toBe(true)
    expect(await store.commentsOnDay('1999-01-01')).toEqual([])
  })

  // The workbench project and its line (design record 2026-11-04, §5.1): stored, logged on change,
  // and read by the sweep's status rows.
  it('stores a project ticket and reads its project and line in the status rows', async () => {
    if (!db.ok) return
    const t = await store.create('ann', { ...input, project: 'WEB', line: 'v5' })
    expect(t).toMatchObject({ project: 'WEB', line: 'v5' })
    await store.update('ann', t.seq, { line: 'default' })
    expect((await store.activity(t.seq)).map((a) => a.action)).toContain('set line to default')
    const row = (await store.statusRows()).find((r) => r.seq === t.seq)
    expect(row).toMatchObject({ project: 'WEB', line: 'default', repo: '' })
  })

  // Review round 3: the routing checks bound the trimmed value (`assertRoutingShape`), so the store
  // keeps the trimmed value too; a padded one the checks let through would otherwise break the
  // column's length constraint, and an unchanged value resent with blanks would read as a change.
  it('stores the project and line trimmed, on create and on update', async () => {
    if (!db.ok) return
    const padded = ` ${'P'.repeat(140)} `
    const t = await store.create('ann', { ...input, project: padded, line: ' v5 ' })
    expect(t).toMatchObject({ project: 'P'.repeat(140), line: 'v5' })
    await store.update('ann', t.seq, { project: ' WEB ', line: ' v5  ' })
    const read = await store.get(t.seq)
    expect(read).toMatchObject({ project: 'WEB', line: 'v5' })
    const actions = (await store.activity(t.seq)).map((a) => a.action)
    expect(actions).toContain('set workbench project to WEB')
    expect(actions.filter((a) => a.startsWith('set line'))).toEqual([])
  })

  it('lists open tickets only and newest modified first', async () => {
    if (!db.ok) return
    const done = await store.create('ann', input)
    await store.setStatus('ann', done.seq, 'Done')
    const gone = await store.create('ann', input)
    await store.setStatus('ann', gone.seq, 'Cancelled')
    const open = await store.list({ open: true })
    const ids = open.map((r) => r.seq)
    expect(ids).not.toContain(done.seq)
    expect(ids).not.toContain(gone.seq)
    const all = await store.list({})
    expect(all.map((r) => r.seq)).toEqual(expect.arrayContaining([done.seq, gone.seq]))
    const mods = all.map((r) => r.modified)
    expect(mods).toEqual([...mods].sort().reverse())
    expect(await store.list({ limit: 2 })).toHaveLength(2)
    expect((await store.statusRows())[0]).toEqual(
      expect.objectContaining({ seq: expect.any(String), status: expect.any(String) }),
    )
  })
})
