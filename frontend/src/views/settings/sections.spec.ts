import { describe, expect, it } from 'vitest'
import type { SettingView } from '@/integrations/contract'
import { sectionOf, sectionsOf } from './sections'

const row = (key: string): SettingView => ({
  key,
  group: 'gitlab',
  label: key,
  secret: false,
  source: 'unset',
  configured: false,
})

describe('settings sections', () => {
  it('files each key by what it configures, the first matching rule winning', () => {
    expect(sectionOf('gitlab', 'GITLAB_OAUTH_CLIENT_ID')).toBe('oauth')
    expect(sectionOf('gitlab', 'GITLAB_KPI_KW')).toBe('kpi')
    expect(sectionOf('gitlab', 'GITLAB_TOKEN')).toBe('connection')
    expect(sectionOf('gitlab', 'KB_WIKI_READ_TOKEN')).toBe('wiki')
    expect(sectionOf('gitlab', 'KB_PROJECT_WIKIS')).toBe('wiki')
    expect(sectionOf('gitlab', 'KB_GITLAB_TOKEN')).toBe('kb')
    expect(sectionOf('erpnext', 'ERPNEXT_API_KEY')).toBe('connection')
    expect(sectionOf('erpnext', 'WORKFLOW_ERPNEXT_WEBHOOK_SECRET')).toBe('webhook')
    expect(sectionOf('tickets', 'INTERNAL_TICKETS_ENABLED')).toBe('internal')
    expect(sectionOf('agents', 'ADVISOR_TICKET_INVESTIGATOR_ENABLED')).toBe('investigator')
    expect(sectionOf('agents', 'ADVISOR_CAP_C4')).toBe('capabilities')
  })

  it('puts a key no rule knows under other, so nothing the backend lists is hidden', () => {
    expect(sectionOf('gitlab', 'SOMETHING_NEW')).toBe('other')
  })

  it('orders sections for display, drops the empty ones and keeps the catalogue order inside', () => {
    const out = sectionsOf('gitlab', [
      row('SOMETHING_NEW'),
      row('LADDER_GITLAB_TOKEN'),
      row('GITLAB_OAUTH_CLIENT_ID'),
      row('GITLAB_TOKEN'),
      row('GITLAB_BASE_URL'),
    ])
    expect(out.map((s) => s.id)).toEqual(['connection', 'oauth', 'ladder', 'other'])
    expect(out[0].settings.map((s) => s.key)).toEqual(['GITLAB_TOKEN', 'GITLAB_BASE_URL'])
  })
})
