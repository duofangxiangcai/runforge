import type { FrappeDoc } from '../core/connectors/frappe'
import { hdTicketToTicket, ticketCreateToHd, ticketUpdateToHd } from './hd-ticket-mapping'

// The workbench project and line of an HD Ticket (design record 2026-11-04, §5.1): the custom fields
// `custom_project` and `custom_line` beside `custom_repo`, escaped like every Data field.
describe('hd-ticket mapping, the workbench project', () => {
  it('reads the project and the line a ticket names', () => {
    const doc: FrappeDoc = {
      name: 10,
      subject: 'x',
      status: 'Open',
      custom_project: 'WEB',
      custom_line: 'version/5.0',
    }
    expect(hdTicketToTicket(doc, [])).toMatchObject({ project: 'WEB', line: 'version/5.0' })
  })

  it('reads an ERPNext without the fields as a ticket naming no project', () => {
    const t = hdTicketToTicket(
      { name: 10, subject: 'x', status: 'Open', custom_repo: 'workbench-demo/a' },
      [],
    )
    expect(t).toMatchObject({ repo: 'workbench-demo/a', project: '', line: '' })
  })

  it('reads a null field as empty, as a list projection answers a missing column', () => {
    const doc: FrappeDoc = { name: 1, subject: 'x', status: 'Open', custom_project: null }
    expect(hdTicketToTicket(doc, []).project).toBe('')
  })

  it('writes the project and line on create, escaped, and nothing when none is named', () => {
    const base = { title: { de: 't', en: 't', zh: 't' }, ticketType: 'Bug' }
    expect(ticketCreateToHd({ ...base, project: 'A<B', line: 'v5' })).toMatchObject({
      custom_project: 'A&lt;B',
      custom_line: 'v5',
    })
    const none = ticketCreateToHd({ ...base, repo: 'workbench-demo/a' })
    expect(none.custom_project).toBeUndefined()
    expect(none.custom_line).toBeUndefined()
  })

  it('writes the project and line a patch names, an empty one included', () => {
    expect(ticketUpdateToHd({ project: 'WEB', line: '' })).toEqual({
      custom_project: 'WEB',
      custom_line: '',
    })
  })

  it('round-trips a typed key through the escape', () => {
    const doc = ticketCreateToHd({
      title: { de: 't', en: 't', zh: 't' },
      ticketType: 'Bug',
      project: 'R&D <core>',
    })
    const back = hdTicketToTicket({ name: 1, subject: 't', status: 'Open', ...doc }, [])
    expect(back.project).toBe('R&D <core>')
  })
})
