import { beforeEach, describe, expect, it } from 'vitest'
import { MockRelayService } from './mockProvider'

describe('MockRelayService', () => {
  let svc: MockRelayService

  beforeEach(() => {
    svc = new MockRelayService()
  })

  it('seeds tickets', async () => {
    const tickets = await svc.list()
    expect(tickets.length).toBeGreaterThanOrEqual(3)
  })

  it('seeds one Jira ticket, WB-1, and every other ticket as ERPNext', async () => {
    expect(await svc.listSources()).toEqual(['erpnext', 'jira', 'internal'])
    const jira = await svc.list({ source: 'jira' })
    expect(jira.map((t) => t.id)).toEqual(['WB-1'])
    const erpnext = await svc.list({ source: 'erpnext' })
    expect(erpnext.length).toBeGreaterThanOrEqual(3)
    expect(erpnext.every((t) => t.source === 'erpnext')).toBe(true)
  })

  it('seeds one internal ticket, AIWB-1, and numbers new ones AIWB-<n>', async () => {
    expect((await svc.list({ source: 'internal' })).map((t) => t.id)).toEqual(['AIWB-1'])
    const created = await svc.create({
      title: { en: 'Internal one', de: '', zh: '' },
      ticketType: 'Feature',
      source: 'internal',
    })
    expect(created.id).toMatch(/^AIWB-\d+$/)
    expect(created.source).toBe('internal')
  })

  // A linked MR carries no AI value of its own: the only MR-level AI state is the AI review the MR
  // page reads from GitLab, and a value spelled like the commit trailer must not reappear here.
  it('links merge requests by url, iid, merge state and time only', async () => {
    const linked = (await svc.list()).flatMap((t) => t.linkedMrs)
    expect(linked.length).toBeGreaterThan(0)
    for (const mr of linked) expect(Object.keys(mr).sort()).toEqual(['at', 'iid', 'merged', 'url'])
  })

  it('creates a ticket in Open with an autonamed id', async () => {
    const created = await svc.create({
      title: { en: 'New', de: 'Neu', zh: '新' },
      direction: 'DE→CN',
      ticketType: 'Feature',
    })
    expect(created.status).toBe('Open')
    expect(created.id).toMatch(/^DECN-\d{4}$/)
    expect(created.creator).toBe('bob') // requesting side owner for DE→CN
  })

  it('rejects a stale optimistic-concurrency save', async () => {
    const [t] = await svc.list()
    await expect(
      svc.update({ id: t.id, modified: 'stale', patch: { requirementRef: 'X' } }),
    ).rejects.toThrow(/changed since/)
  })

  it('rejects editing the requirement core once locked (≥ Accepted)', async () => {
    // DECN-0001 is seeded In Dev → locked.
    const locked = (await svc.list()).find((t) => t.status === 'In Dev')!
    await expect(
      svc.update({ id: locked.id, modified: locked.modified, patch: { requirementRef: 'X' } }),
    ).rejects.toThrow(/locked/)
  })

  it('updates an unlocked (Open) ticket and bumps modified', async () => {
    const open = (await svc.list()).find((t) => t.status === 'Open')!
    const updated = await svc.update({
      id: open.id,
      modified: open.modified,
      patch: { requirementRef: 'REQ-9999' },
    })
    expect(updated.requirementRef).toBe('REQ-9999')
    expect(updated.modified).not.toBe(open.modified)
    // The UTC time moves forward with it, so the store's cross-source sort sees the change.
    expect(open.modifiedUtc).toBe('2026-06-08T08:00:00.000Z')
    expect(updated.modifiedUtc > open.modifiedUtc).toBe(true)
    expect(new Date(updated.modifiedUtc).toISOString()).toBe(updated.modifiedUtc)
  })

  it('ignores a patch key that is present but undefined', async () => {
    const open = (await svc.list()).find((t) => t.status === 'Open')!
    const updated = await svc.update({
      id: open.id,
      modified: open.modified,
      patch: { description: undefined, requirementRef: 'REQ-9998' },
    })
    expect(updated.description).toBe(open.description)
    expect(updated.requirementRef).toBe('REQ-9998')
  })

  // The RelayService contract is promise-shaped: a `.then/.catch` caller must see the failure.
  it('rejects, rather than throws, for an unknown ticket id', async () => {
    let pending: Promise<unknown> | undefined
    expect(() => {
      pending = svc.get('NOPE-1')
    }).not.toThrow()
    await expect(pending).rejects.toThrow('Relay ticket not found: NOPE-1')
    await expect(svc.setStatus({ id: 'NOPE-1', status: 'Open' })).rejects.toThrow('not found')
  })

  it('hands out copies a caller cannot write through into the store', async () => {
    const [first] = await svc.list()
    const copy = await svc.get(first.id)
    copy.comments.push({ ...copy.comments[0], id: 'injected' })
    copy.comments[0].attachments.push({ ...(copy.attachments[0] ?? {}), name: 'injected' } as never)
    copy.activity.push({ ...(copy.activity[0] ?? {}), id: 'injected' } as never)
    const fresh = await svc.get(first.id)
    expect(fresh.comments.some((c) => c.id === 'injected')).toBe(false)
    expect(fresh.comments[0].attachments.some((a) => a.name === 'injected')).toBe(false)
    expect(fresh.activity.some((a) => a.id === 'injected')).toBe(false)
  })

  // No legality check anywhere in this path: ERPNext runs no state machine, so the mock refuses only
  // what ERPNext itself would refuse — a name that is not in the vocabulary.
  it('moves a ticket to any status in the vocabulary', async () => {
    const open = (await svc.list()).find((t) => t.status === 'Open')!
    const done = await svc.setStatus({ id: open.id, status: 'Done' })
    expect(done.status).toBe('Done')
    // Nothing about the previous status constrains the next one.
    const back = await svc.setStatus({ id: open.id, status: 'In Dev' })
    expect(back.status).toBe('In Dev')
  })

  it('refuses a status ERPNext would not recognise', async () => {
    const open = (await svc.list()).find((t) => t.status === 'Open')!
    await expect(svc.setStatus({ id: open.id, status: 'Nonsense' })).rejects.toThrow(
      /Unknown status/,
    )
  })

  it('posts thread messages', async () => {
    const open = (await svc.list()).find((t) => t.status === 'Open')!
    const withMsg = await svc.postThread({
      id: open.id,
      side: 'DE',
      author: 'becker',
      source: 'user',
      lang: 'en',
      text: 'hello',
    })
    expect(withMsg.ticket.thread.at(-1)?.text).toBe('hello')
  })

  it('soft-cancels and reopens (no delete)', async () => {
    const open = (await svc.list()).find((t) => t.status === 'Open')!
    const cancelled = await svc.setStatus({ id: open.id, status: 'Cancelled' })
    expect(cancelled.status).toBe('Cancelled')
    // Still present in the store, reopenable.
    expect((await svc.list()).some((t) => t.id === open.id)).toBe(true)
    const reopened = await svc.setStatus({ id: open.id, status: 'Open' })
    expect(reopened.status).toBe('Open')
  })

  it('returns cloned tickets (callers cannot mutate the store)', async () => {
    const [a] = await svc.list()
    a.title.en = 'MUTATED'
    const [b] = await svc.list()
    expect(b.title.en).not.toBe('MUTATED')
  })

  it('clarifyRound never asks a question (no real model in demo mode)', async () => {
    const svc = new MockRelayService()
    const result = await svc.clarifyRound([{ role: 'draft', text: 'brief text' }])
    expect(result).toEqual({ phase: 'done', clarifiedText: 'brief text', consistencyCheck: null })
  })

  it('whoAmI rejects — no real ERPNext connection in demo mode', async () => {
    await expect(svc.whoAmI()).rejects.toThrow()
  })

  // The demo path keeps files in memory (nothing leaves the session), but must answer the same shapes
  // the real provider does — including that a download is scoped to the ticket that owns the file.
  it('creates a ticket with its files attached, deriving size and image-ness', async () => {
    const { ticket, failedAttachments } = await svc.createWithAttachments(
      {
        title: { en: 'With files', de: '', zh: '' },
        direction: 'DE→CN',
        ticketType: 'Bug',
      },
      [
        new File(['hello'], 'notes.txt', { type: 'text/plain' }),
        new File(['PNGDATA'], 'shot.png', { type: 'image/png' }),
        new File(['<svg/>'], 'logo.svg', { type: 'image/svg+xml' }),
      ],
      [],
    )

    expect(failedAttachments).toEqual([])
    expect(ticket.attachments.map((a) => a.fileName)).toEqual(['notes.txt', 'shot.png', 'logo.svg'])
    expect(ticket.attachments[0].size).toBe(5)
    expect(ticket.attachments.map((a) => a.isImage)).toEqual([false, true, false])
  })

  it('assigns the picked people at create time', async () => {
    const { ticket, failedAssignees } = await svc.createWithAttachments(
      {
        title: { en: 'Assigned', de: '', zh: '' },
        direction: 'DE→CN',
        ticketType: 'Bug',
      },
      [],
      ['alice@example.com', 'carol@example.com'],
    )

    expect(ticket.assignees).toEqual(['alice@example.com', 'carol@example.com'])
    // Nothing in demo mode can refuse an assignment — the real failure is ERPNext saying no.
    expect(failedAssignees).toEqual([])
  })

  // The BFF writes this row itself, because ERPNext does not: assigning only creates a ToDo. Demo has
  // to write it too, or the feed looks empty here and populated against a real instance.
  it('records the create-time assignment in the activity feed', async () => {
    const { ticket } = await svc.createWithAttachments(
      {
        title: { en: 'Assigned', de: '', zh: '' },
        direction: 'DE→CN',
        ticketType: 'Bug',
      },
      [],
      ['alice@example.com', 'carol@example.com'],
    )

    expect(ticket.activity.map((a) => a.action)).toEqual([
      'assigned alice@example.com, carol@example.com',
    ])
  })

  it('records a later roster change as one activity row', async () => {
    const [first] = await svc.list()
    await svc.setAssignees({ id: first.id, assignees: ['alice@example.com'] })
    const before = (await svc.get(first.id)).activity.length

    const t = await svc.setAssignees({ id: first.id, assignees: ['carol@example.com'] })

    expect(t.activity.slice(before).map((a) => a.action)).toEqual([
      'assigned carol@example.com & unassigned alice@example.com',
    ])
  })

  // Demo has to show both lists, or the feature is invisible until someone points the app at a real
  // ERPNext — and with them the two branches only a real instance would otherwise exercise: a file
  // posted on a comment, and an activity row written by our own robot.
  it('seeds a comment carrying a file, and a system-written activity row', async () => {
    const [first] = await svc.list()
    const t = await svc.get(first.id)

    expect(t.comments.some((c) => c.attachments.length > 0)).toBe(true)
    expect(t.activity.some((a) => a.bySystem)).toBe(true)
  })

  it('seeds both lists oldest first', async () => {
    const [first] = await svc.list()
    const t = await svc.get(first.id)

    expect(t.comments.map((c) => c.at)).toEqual([...t.comments.map((c) => c.at)].sort())
    expect(t.activity.map((a) => a.at)).toEqual([...t.activity.map((a) => a.at)].sort())
  })

  // A reply lands in the list the panel actually renders, and the files it was posted with hang off
  // that comment rather than off the ticket.
  it('records a reply as a comment, with its files attached to it', async () => {
    const [first] = await svc.list()
    const { ticket, failedAttachments } = await svc.postThread(
      {
        id: first.id,
        side: 'CN',
        author: 'wang',
        source: 'user',
        lang: 'en',
        text: 'trace attached',
      },
      [new File(['x'], 'trace.log', { type: 'text/plain' })],
    )

    const posted = ticket.comments[ticket.comments.length - 1]
    expect(posted.text).toBe('trace attached')
    expect(posted.attachments.map((a) => a.fileName)).toEqual(['trace.log'])
    expect(failedAttachments).toEqual([])
  })

  // The picker always asks the provider rather than filtering a list itself, so mock has to search the
  // same way real does: an empty query is the first page, and a query matches on email or name.
  it('searches its agent roster by email or name, and lists the first page when asked for nothing', async () => {
    expect((await svc.searchAgents('')).length).toBeGreaterThan(0)
    expect((await svc.searchAgents('alice')).map((a) => a.value)).toEqual(['alice@example.com'])
    expect((await svc.searchAgents('Bob')).map((a) => a.value)).toEqual(['bob@example.com'])
    expect(await svc.searchAgents('nobody-here')).toEqual([])
  })

  // Demo has to hand back the same field names the real search does — value/description/label, with
  // the human name in `description` — or the picker would read one field in demo mode and a different
  // one against ERPNext, and only the second would be caught.
  it('shapes each agent the way search_link does, with the name in `description`', async () => {
    expect(await svc.searchAgents('alice')).toEqual([
      { value: 'alice@example.com', description: 'Alice Example', label: 'alice@example.com' },
    ])
  })

  it('serves the stored bytes back for a file on that ticket', async () => {
    const { ticket } = await svc.createWithAttachments(
      {
        title: { en: 'With files', de: '', zh: '' },
        direction: 'DE→CN',
        ticketType: 'Bug',
      },
      [new File(['hello'], 'notes.txt', { type: 'text/plain' })],
      [],
    )

    const blob = await svc.downloadAttachment(ticket.id, ticket.attachments[0].name)

    expect(await blob.text()).toBe('hello')
  })

  it('refuses a download for a file that is not on that ticket', async () => {
    const { ticket } = await svc.createWithAttachments(
      {
        title: { en: 'With files', de: '', zh: '' },
        direction: 'DE→CN',
        ticketType: 'Bug',
      },
      [new File(['hello'], 'notes.txt', { type: 'text/plain' })],
      [],
    )

    await expect(svc.downloadAttachment('DECN-0001', ticket.attachments[0].name)).rejects.toThrow()
  })

  it('seeds every ticket with an attachments array so consumers never guard for undefined', async () => {
    const tickets = await svc.list()
    expect(tickets.every((t) => Array.isArray(t.attachments))).toBe(true)
  })

  // Configured, because the demo HAS a project list — reporting itself unconfigured would make the
  // demo exercise the text-box fallback instead of the picker the real deployment shows.
  it('searches the demo projects and reports itself configured', async () => {
    const all = await svc.searchRepos('')
    expect(all.configured).toBe(true)
    expect(all.projects.length).toBeGreaterThan(1)

    const hits = await svc.searchRepos('work')
    expect(hits.projects.every((p) => p.path.includes('work') || p.name.includes('work'))).toBe(
      true,
    )
  })
})

// The digest is derived on request and stored nowhere, so the demo computes one too rather than
// seeding a canned answer — a seeded one would keep reading the same after the description changed.
describe('MockRelayService digest', () => {
  it('answers with a headline and the todos it found in the description', async () => {
    const svc = new MockRelayService()
    const [first] = await svc.list()

    const d = await svc.digestTicket(first.id, 'en')

    expect(d.headline).not.toBe('')
    expect(Array.isArray(d.todos)).toBe(true)
  })

  it('answers empty for a ticket with neither a description nor a comment', async () => {
    const svc = new MockRelayService()
    const list = await svc.list()
    const blank = list.find((t) => !t.description && t.comments.length === 0)

    const d = await svc.digestTicket(blank!.id, 'en')

    expect(d).toEqual({ headline: '', todos: [] })
  })

  it('keeps the first sentence of the first line, terminator included, as the headline', async () => {
    const svc = new MockRelayService()
    const open = (await svc.list()).find((t) => t.status === 'Open')!
    await svc.update({
      id: open.id,
      modified: open.modified,
      patch: { description: 'Export fails. It started Monday.\nCheck the log' },
    })
    const d = await svc.digestTicket(open.id, 'en')
    expect(d.headline).toBe('[en] Export fails.')
  })

  // The thread is where a ticket's ask moves after it is raised, so the demo reads it too — otherwise
  // the offline version of the feature answers a different question from the real one.
  it('takes the comments into account, not just the description', async () => {
    const svc = new MockRelayService()
    const [first] = await svc.list()
    const withComments = await svc.get(first.id)
    expect(withComments.comments.length).toBeGreaterThan(0)

    const d = await svc.digestTicket(first.id, 'en')

    const last = withComments.comments[withComments.comments.length - 1].text
    expect(d.todos.some((t) => last.includes(t) || t.includes(last))).toBe(true)
  })
})

describe('MockRelayService.ticketLink', () => {
  it('links an ERPNext and a Jira ticket to a tracker page, an internal one to none', async () => {
    const svc = new MockRelayService()
    const tickets = await svc.list()
    const erp = tickets.find((t) => t.source === 'erpnext')!
    expect(await svc.ticketLink(erp.id)).toMatch(new RegExp(`/app/hd-ticket/${erp.id}$`))
    expect(await svc.ticketLink('WB-1')).toMatch(/\/browse\/WB-1$/)
    expect(await svc.ticketLink('AIWB-1')).toBeNull()
  })
})
