import type { JiraConfig } from './jira/jira-config'
import { ticketLinkFor, ticketUrl, ticketUrlBases, trackerUrl } from './ticket-url'

const bases = (erpnext: string, jira: string | null = null) => ({
  erpnext,
  jira,
  isJira: (id: string) => id.startsWith('WB-'),
})

describe('ticketUrl', () => {
  it('builds the ERPNext desk URL', () => {
    expect(ticketUrl('HD-0042', bases('https://erp.example.com/'))).toBe(
      'https://erp.example.com/app/hd-ticket/HD-0042',
    )
  })

  it('is null when the base is unconfigured, rather than a dead relative link', () => {
    expect(ticketUrl('HD-0042', bases(''))).toBeNull()
  })

  it('encodes a ticket ref that would otherwise break the path', () => {
    expect(ticketUrl('HD 42/x', bases('https://e.com'))).toBe(
      'https://e.com/app/hd-ticket/HD%2042%2Fx',
    )
  })

  it('links an internal ref to the Workbench ticket page, whatever is configured', () => {
    expect(ticketUrl('AIWB-3', bases(''))).toBe('/pipeline/tickets?ticket=AIWB-3')
  })

  it('links a Jira ref to its browse page, and to nothing without a Jira base', () => {
    expect(ticketUrl('WB-1', bases('https://e.com', 'https://x.atlassian.net/'))).toBe(
      'https://x.atlassian.net/browse/WB-1',
    )
    expect(ticketUrl('WB-1', bases('https://e.com', null))).toBeNull()
  })
})

describe('trackerUrl', () => {
  it('links ERPNext and Jira refs to their tracker like ticketUrl does', () => {
    expect(trackerUrl('HD-0042', bases('https://erp.example.com'))).toBe(
      'https://erp.example.com/app/hd-ticket/HD-0042',
    )
    expect(trackerUrl('WB-1', bases('', 'https://x.atlassian.net'))).toBe(
      'https://x.atlassian.net/browse/WB-1',
    )
  })

  it('is null for an internal ref: the Workbench is its tracker', () => {
    expect(trackerUrl('AIWB-3', bases('https://erp.example.com'))).toBeNull()
  })

  it('is null for an empty ref and for an unconfigured base', () => {
    expect(trackerUrl('', bases('https://erp.example.com'))).toBeNull()
    expect(trackerUrl('HD-1', bases(''))).toBeNull()
  })
})

const JIRA: JiraConfig = {
  baseUrl: 'https://x.atlassian.net/',
  projectKeys: ['WB'],
  defaultProject: 'WB',
  fields: { repo: '', requirementRef: '', direction: '', project: '', line: '' },
}

describe('ticketUrlBases', () => {
  it('names a ref Jira only when its key is a configured project', () => {
    const b = ticketUrlBases('https://erp.example.com', JIRA)
    expect(b.isJira('WB-1')).toBe(true)
    expect(b.isJira('HD-1')).toBe(false)
    expect(b.jira).toBe('https://x.atlassian.net/')
  })

  it('has no Jira without a Jira config, and an empty ERPNext base for none', () => {
    const b = ticketUrlBases(undefined, null)
    expect(b).toMatchObject({ erpnext: '', jira: null })
    expect(b.isJira('WB-1')).toBe(false)
  })
})

describe('ticketLinkFor', () => {
  it('links each ref to its own tracker', () => {
    const link = ticketLinkFor(() => 'https://erp.example.com/', JIRA)
    expect(link('42')).toBe('https://erp.example.com/app/hd-ticket/42')
    expect(link('WB-7')).toBe('https://x.atlassian.net/browse/WB-7')
    expect(link('AIWB-1')).toBeNull()
  })

  it('reads the ERPNext base per call, so a changed setting takes effect at once', () => {
    let base = ''
    const link = ticketLinkFor(() => base, null)
    expect(link('42')).toBeNull()
    base = 'https://erp.example.com'
    expect(link('42')).toBe('https://erp.example.com/app/hd-ticket/42')
  })
})
