import { Logger } from '@nestjs/common'
import type { FrappeDoc } from '../core/connectors/frappe'
import {
  actionToHdStatus,
  activitiesToActivity,
  activitiesToComments,
  commentsToThread,
  fileToAttachment,
  hdStatusToRelay,
  extractLinks,
  hdTicketToParts,
  hdTicketToTicket,
  htmlToText,
  todosToAssignees,
  textToDescriptionHtml,
  ticketCreateToHd,
  ticketUpdateToHd,
} from './hd-ticket-mapping'

describe('hdStatusToRelay', () => {
  it('reports an unknown status as Open and logs it once, not per call', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    expect(hdStatusToRelay('Waiting for Customer')).toBe('Open')
    expect(hdStatusToRelay('Waiting for Customer')).toBe('Open')
    expect(
      warn.mock.calls.filter(([m]) => String(m).includes('Waiting for Customer')),
    ).toHaveLength(1)
    warn.mockRestore()
  })

  it('maps the 4 native statuses and passes through our own labels', () => {
    expect(hdStatusToRelay('Open')).toBe('Open')
    expect(hdStatusToRelay('Replied')).toBe('In Dev')
    expect(hdStatusToRelay('Resolved')).toBe('Done')
    expect(hdStatusToRelay('Closed')).toBe('Cancelled')
    expect(hdStatusToRelay('Accepted')).toBe('Accepted') // 2B forward-compat
    expect(hdStatusToRelay('In Review')).toBe('In Review')
    expect(hdStatusToRelay('???')).toBe('Open')
  })
})

describe('actionToHdStatus', () => {
  it('maps transition actions to HD statuses', () => {
    expect(actionToHdStatus('Mark Done')).toBe('Resolved')
    expect(actionToHdStatus('Cancel')).toBe('Closed')
    expect(actionToHdStatus('Start Dev')).toBe('Replied')
    expect(actionToHdStatus('Submit for Review')).toBe('Replied')
    expect(actionToHdStatus('Accept')).toBe('Open')
    expect(actionToHdStatus('Reopen')).toBe('Open')
  })

  // REQ-0038, found on the live instance: cids-erpnext.example.com already carries our six labels as
  // HD Ticket Status records and has NO `Replied`/`Resolved`/`Closed`. The 2A mapping there is not
  // merely lossy, it is invalid — `Mark Done` wrote `Resolved` and Frappe answered 417
  // LinkValidationError, which `project()` swallows, so a JobRun could reach `done` while its ticket
  // sat at `Open` forever. `hdStatusToRelay` has always passed our labels through; this is the same
  // forward-compatibility on the write side.
  describe('on an instance that already has our labels (2B)', () => {
    const available = new Set(['Open', 'Accepted', 'In Dev', 'In Review', 'Done', 'Cancelled'])

    it('targets the precise label instead of the lossy native status', () => {
      expect(actionToHdStatus('Accept', available)).toBe('Accepted')
      expect(actionToHdStatus('Start Dev', available)).toBe('In Dev')
      expect(actionToHdStatus('Submit for Review', available)).toBe('In Review')
      expect(actionToHdStatus('Mark Done', available)).toBe('Done')
      expect(actionToHdStatus('Cancel', available)).toBe('Cancelled')
      expect(actionToHdStatus('Reopen', available)).toBe('Open')
    })

    it('falls back per action, not all-or-nothing', () => {
      // A half-migrated instance: only `In Dev` was added. Every other action keeps the native
      // target, because writing a status the instance does not have is what fails.
      const partial = new Set(['Open', 'In Dev'])
      expect(actionToHdStatus('Start Dev', partial)).toBe('In Dev')
      expect(actionToHdStatus('Mark Done', partial)).toBe('Resolved')
    })

    it('is unchanged when the vocabulary is unknown or native-only', () => {
      expect(actionToHdStatus('Mark Done', new Set())).toBe('Resolved')
      expect(actionToHdStatus('Start Dev', new Set(['Open', 'Replied', 'Resolved']))).toBe(
        'Replied',
      )
    })
  })
})

describe('ticket type', () => {
  // The vocabulary is ERPNext's (`HD Ticket Type`), so nothing is mapped in either direction. The
  // mapping this replaces folded Feature/Spec into `Unspecified` on the way out and read every
  // non-Bug/Question value back as `Spec` — picking Feature stored, and then displayed, something
  // else.
  it('travels verbatim in both directions, including names this build never listed', () => {
    expect(ticketUpdateToHd({ ticketType: 'Feature' })).toEqual({ ticket_type: 'Feature' })
    expect(ticketUpdateToHd({ ticketType: 'Spec' })).toEqual({ ticket_type: 'Spec' })
    expect(
      ticketCreateToHd({
        title: { de: '', en: 'x', zh: '' },
        direction: 'DE→CN',
        ticketType: 'Incident',
      }).ticket_type,
    ).toBe('Incident')
    expect(hdTicketToTicket({ name: 'T', ticket_type: 'Incident' }, []).ticketType).toBe('Incident')
  })

  it('reads a ticket with no type as empty rather than inventing one', () => {
    expect(hdTicketToTicket({ name: 'T' }, []).ticketType).toBe('')
  })
})

describe('hdTicketToTicket', () => {
  it('marks every ticket as coming from erpnext', () => {
    expect(hdTicketToTicket({ name: 'T' }, []).source).toBe('erpnext')
  })

  it('maps an HD Ticket doc to a RelayTicket with defaults; title is a subject placeholder', () => {
    const doc: FrappeDoc = {
      name: 7,
      subject: 'Login bug',
      status: 'Replied',
      ticket_type: 'Bug',
      raised_by: 'cndeveloper@corp.example.com',
      description: '<p>Steps to reproduce…</p>',
      modified: '2026-06-10 06:00:00',
    }
    const t = hdTicketToTicket(doc, [])
    expect(t.id).toBe('7')
    expect(t.title).toEqual({ de: 'Login bug', en: 'Login bug', zh: 'Login bug' })
    expect(t.description).toBe('<p>Steps to reproduce…</p>')
    expect(t.status).toBe('In Dev')
    expect(t.ticketType).toBe('Bug')
    expect(t.creator).toBe('cndeveloper@corp.example.com')
    // 2B custom fields absent on this doc (pre-2B ticket) — safe defaults, not a crash.
    expect(t.direction).toBe('DE→CN')
    expect(t).not.toHaveProperty('deOwner')
    expect(t).not.toHaveProperty('cnOwner')
    expect(t.requirementRef).toBe('')
    expect(t.repo).toBe('')
    expect(t.linkedMrs).toEqual([])
    expect(t.modified).toBe('2026-06-10 06:00:00')
    // Site-local Europe/Berlin summer time by default; `modified` itself stays the lock token.
    expect(t.modifiedUtc).toBe('2026-06-10T04:00:00.000Z')
  })

  it('reads `modified` in the configured site time zone', () => {
    const doc: FrappeDoc = { name: 'T', modified: '2026-01-10 06:00:00.123456' }
    expect(hdTicketToTicket(doc, [], [], [], [], 'Asia/Shanghai').modifiedUtc).toBe(
      '2026-01-09T22:00:00.123Z',
    )
    expect(hdTicketToTicket({ name: 'T' }, []).modifiedUtc).toBe('')
  })

  it('reads the 2B custom fields (direction/requirement ref) when present', () => {
    const doc: FrappeDoc = {
      name: 8,
      subject: 'Add SEPA export',
      status: 'Open',
      ticket_type: 'Bug',
      custom_direction: 'CN→DE',
      custom_de_owner: 'de.dev@example.de',
      custom_cn_owner: 'cn.dev@corp.example.com',
      custom_requirement_ref: 'REQ-42',
      modified: '2026-06-10 06:00:00',
    }
    const t = hdTicketToTicket(doc, [])
    expect(t.direction).toBe('CN→DE')
    // The DE/CN owner pair is no longer read, even when the doc still carries it.
    expect(t).not.toHaveProperty('deOwner')
    expect(t.requirementRef).toBe('REQ-42')
  })

  // The repo the ticket's work lands in. Since it replaced WORKFLOW_REPO_MAP this is the ONLY thing
  // that routes a ticket to a project, so it has to survive the read verbatim — a mangled value is
  // an attempt cloning the wrong repository, or none.
  it('reads the repo the ticket names', () => {
    const doc: FrappeDoc = {
      name: 10,
      subject: 'Add SEPA export',
      status: 'Open',
      custom_repo: 'workbench-demo/ai-workbench',
    }
    expect(hdTicketToTicket(doc, []).repo).toBe('workbench-demo/ai-workbench')
  })

  it('falls back to DE→CN for an unrecognized custom_direction value', () => {
    const doc: FrappeDoc = { name: 9, subject: 'x', status: 'Open', custom_direction: 'garbage' }
    expect(hdTicketToTicket(doc, []).direction).toBe('DE→CN')
  })
})

describe('ticketCreateToHd', () => {
  it('sends the original subject + mapped type + 2B custom fields (never a translation)', () => {
    const doc = ticketCreateToHd({
      title: { de: '', en: 'New bug', zh: '' },
      direction: 'DE→CN',
      ticketType: 'Bug',
    })
    expect(doc).toEqual({ subject: 'New bug', ticket_type: 'Bug', custom_direction: 'DE→CN' })
  })

  it('sends the detailed explanation as the description HTML when given', () => {
    const doc = ticketCreateToHd({
      title: { de: '', en: 'New bug', zh: '' },
      direction: 'DE→CN',
      ticketType: 'Bug',
      description: 'It crashes on save.',
    })
    expect(doc).toEqual({
      subject: 'New bug',
      ticket_type: 'Bug',
      custom_direction: 'DE→CN',
      description: '<p>It crashes on save.</p>',
    })
  })

  // L-0220: the create form sends plain text, and Helpdesk stores `description` as HTML, so text
  // in angle brackets sent raw became an unknown tag and was gone on the next read ("VAT %: ").
  it('escapes the explanation like an update does, so angle-bracket text survives a read', () => {
    const typed = 'vatLine returns "VAT <rate>%: <amount>"\nif a < b && b > c'
    const doc = ticketCreateToHd({
      title: { de: '', en: 'New bug', zh: '' },
      direction: 'DE→CN',
      ticketType: 'Bug',
      description: typed,
    })
    expect(htmlToText(String(doc.description))).toBe(typed)
  })

  it('passes the requirement ref through when given', () => {
    const doc = ticketCreateToHd({
      title: { de: '', en: 'New bug', zh: '' },
      direction: 'CN→DE',
      ticketType: 'Bug',
      requirementRef: 'REQ-42',
    })
    expect(doc).toEqual({
      subject: 'New bug',
      ticket_type: 'Bug',
      custom_direction: 'CN→DE',
      custom_requirement_ref: 'REQ-42',
    })
  })

  it('leaves custom_direction out when no direction was given', () => {
    const doc = ticketCreateToHd({ title: { de: '', en: 'New bug', zh: '' }, ticketType: 'Bug' })
    expect(doc).toEqual({ subject: 'New bug', ticket_type: 'Bug' })
  })

  it('passes the repo through when given', () => {
    const doc = ticketCreateToHd({
      title: { de: '', en: 'New bug', zh: '' },
      direction: 'CN→DE',
      ticketType: 'Bug',
      repo: 'workbench-demo/ai-workbench',
    })
    expect(doc.custom_repo).toBe('workbench-demo/ai-workbench')
  })

  // Omitted rather than sent as ''. An empty custom field on a create is indistinguishable from one
  // the author cleared, and the sweep reads both as "no repo" — but writing keys nobody set is how a
  // create payload grows fields ERPNext then has to be taught about.
  it('omits the repo when the author picked none', () => {
    const doc = ticketCreateToHd({
      title: { de: '', en: 'New bug', zh: '' },
      direction: 'CN→DE',
      ticketType: 'Bug',
    })
    expect(doc.custom_repo).toBeUndefined()
  })
})

describe('ticketUpdateToHd', () => {
  it('maps description, direction, and the requirement ref (2B — the owners stay create-only)', () => {
    expect(
      ticketUpdateToHd({
        description: 'updated text',
        direction: 'CN→DE',
        requirementRef: 'REQ-43',
      }),
    ).toEqual({
      description: '<p>updated text</p>',
      custom_direction: 'CN→DE',
      custom_requirement_ref: 'REQ-43',
    })
    expect(ticketUpdateToHd({})).toEqual({})
  })

  it('passes ticketType straight through to ticket_type', () => {
    expect(ticketUpdateToHd({ ticketType: 'Bug' })).toEqual({ ticket_type: 'Bug' })
  })

  // Re-picking the repo before the ticket is accepted is a real edit: the picker is on the detail
  // panel too, and until intake freezes the repo onto the JobRun it is still changeable.
  it('maps the repo', () => {
    expect(ticketUpdateToHd({ repo: 'workbench-demo/tools' })).toEqual({
      custom_repo: 'workbench-demo/tools',
    })
  })

  // '' is how the panel says "I cleared it", and it has to survive as a write — dropping falsy
  // values would make the field one-way: settable, never unsettable.
  it('writes an empty repo, because clearing the field is an edit too', () => {
    expect(ticketUpdateToHd({ repo: '' })).toEqual({ custom_repo: '' })
  })

  // The ticket's one real title. ERPNext holds a single `subject`; the German and Chinese titles the
  // ticket carries are display-only translations of it, which is why the patch takes a plain string.
  it('writes the title to the subject', () => {
    expect(ticketUpdateToHd({ title: 'Login returns 404' })).toEqual({
      subject: 'Login returns 404',
    })
  })
})

describe('textToDescriptionHtml', () => {
  // HTML collapses newlines, so a description typed on four lines would come back as one run-on line.
  it('gives every line its own paragraph so the shape survives a round trip', () => {
    expect(textToDescriptionHtml('one\ntwo')).toBe('<p>one</p><p>two</p>')
  })

  it('is empty for empty or blank text, rather than an empty paragraph', () => {
    expect(textToDescriptionHtml('')).toBe('')
    expect(textToDescriptionHtml('   \n  ')).toBe('')
  })

  // Helpdesk renders this field as markup. Our own panel strips tags before displaying, so the danger
  // is entirely on the other side — writing a live tag into a system we share is not made acceptable
  // by our reader happening to be immune to it.
  it('escapes markup so typed text cannot become a live tag in Helpdesk', () => {
    expect(textToDescriptionHtml('<img src=x onerror=alert(1)>')).toBe(
      '<p>&lt;img src=x onerror=alert(1)&gt;</p>',
    )
    expect(textToDescriptionHtml('a & b')).toBe('<p>a &amp; b</p>')
  })

  // The reading side turns `</p>` back into a newline, so what the author typed is what the next
  // reader sees. Asserted end-to-end because each half is useless if the other changes.
  it('round-trips back to the text it was given', () => {
    const typed = 'first line\nsecond line'
    expect(htmlToText(textToDescriptionHtml(typed))).toBe(typed)
  })
})

describe('hdTicketToTicket attachments', () => {
  it('maps the attached File docs onto the ticket', () => {
    const doc: FrappeDoc = { name: 'HD-0009', subject: 'Crash on save', status: 'Open' }
    const files: FrappeDoc[] = [
      { name: 'f1', file_name: 'trace.log', file_size: 400, creation: '2026-07-30 09:00:00' },
      { name: 'f2', file_name: 'screen.png', file_size: 900, creation: '2026-07-30 09:01:00' },
    ]
    const t = hdTicketToTicket(doc, [], files)
    expect(t.attachments).toEqual([
      { name: 'f1', fileName: 'trace.log', size: 400, isImage: false, at: '2026-07-30 09:00:00' },
      { name: 'f2', fileName: 'screen.png', size: 900, isImage: true, at: '2026-07-30 09:01:00' },
    ])
  })

  it('degrades to an empty list when the caller passes no files', () => {
    const doc: FrappeDoc = { name: 'HD-0010', subject: 'No files', status: 'Open' }
    expect(hdTicketToTicket(doc, []).attachments).toEqual([])
  })

  // Assignment is a separate read, like comments and files: it lives in ToDo documents that point at
  // this ticket, not on the ticket document.
  it('carries the assignees off the ticket’s ToDo documents', () => {
    const doc: FrappeDoc = { name: 'HD-0011', subject: 'Assigned', status: 'Open' }
    const todos: FrappeDoc[] = [
      { name: 'TODO-1', allocated_to: 'wang@cn.example.com', status: 'Open' },
    ]
    expect(hdTicketToTicket(doc, [], [], todos).assignees).toEqual(['wang@cn.example.com'])
  })

  it('reads a ticket with no ToDos as nobody', () => {
    const doc: FrappeDoc = { name: 'HD-0012', subject: 'Nobody', status: 'Open' }
    expect(hdTicketToTicket(doc, []).assignees).toEqual([])
  })
})

describe('fileToAttachment', () => {
  it('maps a Frappe File doc and flags a png as previewable', () => {
    const file: FrappeDoc = {
      name: 'e4d9f1a2b7',
      file_name: 'login-error.png',
      file_url: '/private/files/login-error.png',
      file_size: 20481,
      is_private: 1,
      attached_to_doctype: 'HD Ticket',
      attached_to_name: 'HD-0001',
      creation: '2026-07-30 09:15:00',
    }
    expect(fileToAttachment(file)).toEqual({
      name: 'e4d9f1a2b7',
      fileName: 'login-error.png',
      size: 20481,
      isImage: true,
      at: '2026-07-30 09:15:00',
    })
  })

  it('does not mark an svg previewable — it is scriptable XML, not a safe thumbnail', () => {
    const file: FrappeDoc = { name: 'f1', file_name: 'diagram.svg', file_size: 900 }
    expect(fileToAttachment(file).isImage).toBe(false)
  })
})

// Assignment's source of truth is the ToDo doctype, not the `_assign` cache on the document: Frappe
// creates one ToDo per assignee (`allocated_to` + `reference_type`/`reference_name`) and its own
// `assign_to.get` reads exactly that, skipping Cancelled/Closed. We read it the same way.
describe('todosToAssignees', () => {
  const todo = (allocated_to: string, status = 'Open'): FrappeDoc => ({
    name: `TODO-${allocated_to}`,
    allocated_to,
    status,
    reference_type: 'HD Ticket',
    reference_name: 'HD-1',
  })

  it('takes the allocated user off each open assignment', () => {
    expect(todosToAssignees([todo('wang@cn.example.com'), todo('becker@de.example.com')])).toEqual([
      'wang@cn.example.com',
      'becker@de.example.com',
    ])
  })

  // A withdrawn assignment is a ToDo that still exists — Frappe closes or cancels it rather than
  // deleting it. Counting those would keep showing people the work was taken back from.
  it('ignores assignments that were closed or cancelled', () => {
    expect(
      todosToAssignees([
        todo('wang@cn.example.com'),
        todo('becker@de.example.com', 'Closed'),
        todo('li@cn.example.com', 'Cancelled'),
      ]),
    ).toEqual(['wang@cn.example.com'])
  })

  it('reads an unassigned ticket as nobody, and drops rows with no user', () => {
    expect(todosToAssignees([])).toEqual([])
    expect(todosToAssignees([{ name: 'TODO-1', status: 'Open' }])).toEqual([])
  })

  it('does not list the same person twice', () => {
    expect(todosToAssignees([todo('wang@cn.example.com'), todo('wang@cn.example.com')])).toEqual([
      'wang@cn.example.com',
    ])
  })
})

// One timeline out of Helpdesk's two collections. The rows below are the shapes the real
// get_ticket_activities answers with (captured from a live instance), including the `user` object
// Helpdesk joins onto every row.
describe('activitiesToComments / activitiesToActivity', () => {
  const comment = (at: string, content: string): FrappeDoc => ({
    name: `c-${at}`,
    commented_by: 'Administrator',
    content,
    creation: at,
    is_pinned: 0,
    user: { email: 'admin@example.com', image: null, name: 'Administrator' },
  })

  const event = (at: string, action: string, owner = 'admin@example.com'): FrappeDoc => ({
    name: `h-${at}`,
    action,
    owner,
    creation: at,
    user: { email: owner, image: null, name: owner === 'admin@example.com' ? 'Admin' : 'Bot' },
  })

  // Two lists, not one feed: the panel shows them in separate tabs, because "what people said" and
  // "what the system recorded" are read for different reasons. Both come back oldest-first — a reader
  // follows a ticket forwards, and `history` arrives newest-first.
  it('reads comments oldest first', () => {
    const comments = activitiesToComments([
      comment('2026-07-31 09:00:00', '<p>last</p>'),
      comment('2026-07-30 10:07:56', '<p>first</p>'),
    ])

    expect(comments.map((c) => c.at)).toEqual(['2026-07-30 10:07:56', '2026-07-31 09:00:00'])
  })

  it('reads activity oldest first, reversing Helpdesk’s newest-first order', () => {
    const activity = activitiesToActivity([
      event('2026-07-31 08:37:51', 'set status to Accepted'),
      event('2026-07-30 12:00:00', 'set status to Open'),
    ])

    expect(activity.map((a) => a.at)).toEqual(['2026-07-30 12:00:00', '2026-07-31 08:37:51'])
  })

  // A comment carries its own files, hung off the comment rather than the ticket. Helpdesk already
  // joins them onto the row, so dropping them would be throwing away data we asked for.
  it('carries a comment’s own attachments', () => {
    const [c] = activitiesToComments([
      {
        name: 'c1',
        content: '<p>see the trace</p>',
        creation: '2026-07-30 10:07:56',
        attachments: [
          { name: 'f1', file_name: 'trace.log', file_size: 40, creation: '2026-07-30 10:08:00' },
          { name: 'f2', file_name: 'shot.png', file_size: 90, creation: '2026-07-30 10:08:01' },
        ],
      },
    ])

    expect(c.attachments).toEqual([
      { name: 'f1', fileName: 'trace.log', size: 40, isImage: false, at: '2026-07-30 10:08:00' },
      { name: 'f2', fileName: 'shot.png', size: 90, isImage: true, at: '2026-07-30 10:08:01' },
    ])
  })

  it('reads a comment with no files as carrying none', () => {
    const [c] = activitiesToComments([comment('2026-07-30 10:07:56', '<p>hi</p>')])
    expect(c.attachments).toEqual([])
  })

  // `commented_by` is a username ("Administrator"), while the joined `user` carries the actual email
  // and display name. The email is what every other identity in this app is keyed by, so it wins.
  it('takes the identity and display name from the joined user', () => {
    const [entry] = activitiesToComments([comment('2026-07-30 10:07:56', '<p>hi</p>')])

    expect(entry).toEqual({
      id: 'c-2026-07-30 10:07:56',
      author: 'admin@example.com',
      authorName: 'Administrator',
      text: 'hi',
      at: '2026-07-30 10:07:56',
      pinned: false,
      attachments: [],
    })
  })

  // The sweep writes status changes under its own ERPNext credential, so a ticket's history mixes
  // people and our own robot. Hiding the robot would leave "the status changed by itself" unexplained,
  // so it is marked instead.
  it('marks the sweep bot’s events as system, and nobody else’s', () => {
    const activity = activitiesToActivity([
      event('2026-07-31 04:31:42', 'set status to Open', 'workflow-sweep-bot@example.com'),
      event('2026-07-31 04:31:40', 'set status to Done'),
    ])

    expect(activity).toEqual([
      {
        id: 'h-2026-07-31 04:31:40',
        actor: 'admin@example.com',
        actorName: 'Admin',
        action: 'set status to Done',
        at: '2026-07-31 04:31:40',
        bySystem: false,
      },
      {
        id: 'h-2026-07-31 04:31:42',
        actor: 'workflow-sweep-bot@example.com',
        actorName: 'Bot',
        action: 'set status to Open',
        at: '2026-07-31 04:31:42',
        bySystem: true,
      },
    ])
  })

  // A row whose `user` join is missing still has to identify its author: the raw column is all there
  // is, and an entry with a blank name reads as a system message nobody sent.
  it('falls back to the raw owner column when the user join is absent', () => {
    const [c] = activitiesToComments([
      {
        name: 'c1',
        commented_by: 'wang@cn.example.com',
        content: 'x',
        creation: '2026-07-30 10:00:00',
      },
    ])
    const [a] = activitiesToActivity([
      {
        name: 'h1',
        action: 'set status to Open',
        owner: 'wang@cn.example.com',
        creation: '2026-07-30 11:00:00',
      },
    ])

    expect(c).toMatchObject({ author: 'wang@cn.example.com', authorName: 'wang@cn.example.com' })
    expect(a).toMatchObject({ actor: 'wang@cn.example.com', actorName: 'wang@cn.example.com' })
  })

  it('reads a ticket with no activity at all as two empty lists', () => {
    expect(activitiesToComments([])).toEqual([])
    expect(activitiesToActivity([])).toEqual([])
  })

  // ERPNext stores comment bodies as rich text, and that text is written by whoever can comment on the
  // ticket. Handing markup to a browser is the one thing this must never do — so the tags are removed
  // here, at the boundary, rather than trusted downstream.
  it('flattens a comment’s rich text to readable text', () => {
    const [entry] = activitiesToComments([
      { name: 'c1', content: '<p>line one</p><p>line two</p>', creation: 'x' },
    ])

    expect(entry).toMatchObject({ text: 'line one\nline two' })
  })

  // The payload that makes this a security boundary rather than a formatting one: no tag and no
  // handler attribute may survive, and a script's body goes with it rather than landing in the feed as
  // nonsense prose.
  it('lets no markup through', () => {
    const [entry] = activitiesToComments([
      {
        name: 'c1',
        content: '<script>alert(1)</script><img src=x onerror=alert(2)>hi',
        creation: 'x',
      },
    ])

    expect(entry).toMatchObject({ text: 'hi' })
  })

  // Frappe's editor escapes typographic characters numerically rather than by name. Leaving those
  // undecoded would litter the feed with `&#8217;` where the author typed an apostrophe.
  it('decodes numeric entities, not only the named ones', () => {
    const [entry] = activitiesToComments([
      { name: 'c1', content: '<p>it&#8217;s &#8220;done&#8221;</p>', creation: 'x' },
    ])

    expect(entry).toMatchObject({ text: 'it’s “done”' })
  })

  // Escaped markup is prose — someone quoting a tag. It decodes to the characters they typed, and
  // stays harmless because the field is text that consumers render as text. What must NOT happen is
  // decoding before tags are stripped, which would hand the stripper a tag it never saw.
  it('decodes quoted markup to characters rather than re-creating a tag', () => {
    const [entry] = activitiesToComments([
      { name: 'c1', content: '<p>use &lt;b&gt;bold&lt;/b&gt; here</p>', creation: 'x' },
    ])

    expect(entry).toMatchObject({ text: 'use <b>bold</b> here' })
  })

  it('decodes the entities ERPNext escapes, so text reads as written', () => {
    const [entry] = activitiesToComments([
      { name: 'c1', content: '<p>Tom &amp; Jerry&nbsp;&quot;quoted&quot;</p>', creation: 'x' },
    ])

    expect(entry).toMatchObject({ text: 'Tom & Jerry "quoted"' })
  })
})

describe('commentsToThread', () => {
  it('maps HD Ticket Comment docs to thread messages', () => {
    const comments: FrappeDoc[] = [
      { content: 'hi', commented_by: 'a@b.c', creation: '2026-06-10 07:00:00' },
    ]
    expect(commentsToThread(comments)).toEqual([
      {
        side: 'CN',
        author: 'a@b.c',
        source: 'user',
        lang: 'en',
        text: 'hi',
        at: '2026-06-10 07:00:00',
      },
    ])
  })

  it('flattens the markup and prefers the joined user email, like the comments list', () => {
    const comments: FrappeDoc[] = [
      {
        content: '<p>see <b>this</b></p><img src=x onerror=alert(1)>',
        commented_by: 'Administrator',
        user: { email: 'admin@example.test', name: 'Admin' },
        creation: '2026-06-10 07:00:00',
      },
    ]
    expect(commentsToThread(comments)).toEqual([
      expect.objectContaining({ author: 'admin@example.test', text: 'see this' }),
    ])
  })
})

describe('extractLinks', () => {
  it('collects http(s) URLs in first-appearance order, de-duplicated across the texts', () => {
    expect(
      extractLinks([
        'see https://tracker.example/HD-1 and http://wiki.example/x',
        'again https://tracker.example/HD-1',
        'plus https://tracker.example/HD-2',
      ]),
    ).toEqual([
      'https://tracker.example/HD-1',
      'http://wiki.example/x',
      'https://tracker.example/HD-2',
    ])
  })

  it("drops a sentence's trailing punctuation but keeps the URL's own path characters", () => {
    expect(extractLinks(['Read https://example.com/a_b-c/d.html.'])).toEqual([
      'https://example.com/a_b-c/d.html',
    ])
  })

  it('ends a URL at the bracket or quote around it rather than swallowing it', () => {
    expect(
      extractLinks(['(https://example.com/a) <https://example.com/b> "https://example.com/c"']),
    ).toEqual(['https://example.com/a', 'https://example.com/b', 'https://example.com/c'])
  })

  it('finds nothing in text that carries no URL', () => {
    expect(extractLinks(['no links here', ''])).toEqual([])
  })
})

describe('hdTicketToParts', () => {
  const doc: FrappeDoc = {
    name: 'HD-0007',
    subject: 'Export states EUR',
    description: '<p>The CSV export must state EUR.</p><p>See https://tracker.example/HD-7</p>',
    custom_requirement_ref: 'FR-1 the export states EUR',
  }

  it('takes the five parts apart, flattening the stored markup', () => {
    const parts = hdTicketToParts(doc, [
      { name: 'c1', content: '<p>drop the retry list</p>', creation: '2026-06-10 07:00:00' },
    ])

    expect(parts).toEqual({
      title: 'Export states EUR',
      description: 'The CSV export must state EUR.\nSee https://tracker.example/HD-7',
      requirements: 'FR-1 the export states EUR',
      comments: ['drop the retry list'],
      links: ['https://tracker.example/HD-7'],
    })
  })

  it('reads a ticket naming no requirement as empty, never as an invented one', () => {
    const parts = hdTicketToParts({ name: 'HD-0008', subject: 's', description: '' }, [])
    expect(parts.requirements).toBe('')
    expect(parts.links).toEqual([])
  })

  it('collects links out of the comments as well as the description', () => {
    const parts = hdTicketToParts({ name: 'HD-0009', subject: 's', description: '' }, [
      { name: 'c1', content: 'see https://example.com/spec', creation: '2026-06-10 07:00:00' },
    ])
    expect(parts.links).toEqual(['https://example.com/spec'])
  })
})

// L-0227. Frappe sanitizes every Data field that holds `<` or `>` and strips what looks like a tag,
// so "VAT <rate>%: <amount>" was stored as "VAT %: ". The plain-text fields are therefore sent
// escaped (no `<`/`>` left for the sanitizer to act on) and decoded on every read, so what a
// station reads is exactly what was typed.
describe('plain-text HD fields survive the round trip', () => {
  const TYPED = ['VAT <rate>%: <amount>', 'a < b & c', 'literal &lt; stays literal']
  const base = { direction: 'DE→CN' as const, ticketType: 'Bug' }

  // What a value has to look like for Frappe's sanitizer to leave it alone.
  const untouchedByFrappe = (doc: FrappeDoc, fields: string[]): void => {
    for (const field of fields) expect(String(doc[field])).not.toMatch(/[<>]/)
  }

  it.each(TYPED)('create -> read keeps %j in subject, requirement ref and repo', (typed) => {
    const doc = ticketCreateToHd({
      ...base,
      title: { de: '', en: typed, zh: '' },
      requirementRef: typed,
      repo: typed,
    })
    untouchedByFrappe(doc, ['subject', 'custom_requirement_ref', 'custom_repo'])

    const stored: FrappeDoc = { name: 'HD-1', status: 'Open', ...doc }
    const ticket = hdTicketToTicket(stored, [])
    expect(ticket.title.en).toBe(typed)
    expect(ticket.requirementRef).toBe(typed)
    expect(ticket.repo).toBe(typed)

    const parts = hdTicketToParts(stored, [])
    expect(parts.title).toBe(typed)
    expect(parts.requirements).toBe(typed)
  })

  it.each(TYPED)('update -> read keeps %j in subject, requirement ref and repo', (typed) => {
    const doc = ticketUpdateToHd({ title: typed, requirementRef: typed, repo: typed })
    untouchedByFrappe(doc, ['subject', 'custom_requirement_ref', 'custom_repo'])

    const stored: FrappeDoc = { name: 'HD-1', status: 'Open', ...doc }
    const ticket = hdTicketToTicket(stored, [])
    expect(ticket.title.en).toBe(typed)
    expect(ticket.requirementRef).toBe(typed)
    expect(ticket.repo).toBe(typed)
    expect(hdTicketToParts(stored, []).requirements).toBe(typed)
  })

  it('escapes the description once, not twice', () => {
    const doc = ticketCreateToHd({
      ...base,
      title: { de: '', en: 't', zh: '' },
      description: 'a < b',
    })
    expect(doc.description).toBe('<p>a &lt; b</p>')
  })

  it('reads plain values that never needed escaping unchanged', () => {
    const doc = ticketCreateToHd({ ...base, title: { de: '', en: 'Login bug', zh: '' } })
    expect(doc.subject).toBe('Login bug')
  })
})
