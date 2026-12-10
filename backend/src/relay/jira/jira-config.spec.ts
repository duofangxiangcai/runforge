import { jiraAuthHeader } from '../../connector-credentials/connector-credential'
import { isJiraTicketId, readJiraConfig, readJiraConfigOrNull } from './jira-config'

describe('readJiraConfig', () => {
  it('is null without any Jira env', () => {
    expect(readJiraConfig({})).toBeNull()
  })

  it('is null for a base URL without project keys', () => {
    expect(readJiraConfig({ JIRA_BASE_URL: 'https://x.atlassian.net' })).toBeNull()
    expect(
      readJiraConfig({ JIRA_BASE_URL: 'https://x.atlassian.net', JIRA_PROJECT_KEYS: ' , ' }),
    ).toBeNull()
  })

  it('is null for project keys without a base URL', () => {
    expect(readJiraConfig({ JIRA_PROJECT_KEYS: 'WB' })).toBeNull()
  })

  it('trims and upper-cases the keys, the first is the default project', () => {
    const cfg = readJiraConfig({
      JIRA_BASE_URL: 'https://x.atlassian.net',
      JIRA_PROJECT_KEYS: ' wb, KAN ',
    })
    expect(cfg?.projectKeys).toEqual(['WB', 'KAN'])
    expect(cfg?.defaultProject).toBe('WB')
  })

  // A key that is no Jira key would sit in JQL as written and could never own an id.
  it('fails startup naming a project key that is not a Jira key', () => {
    const env = (keys: string) => ({
      JIRA_BASE_URL: 'https://x.atlassian.net',
      JIRA_PROJECT_KEYS: keys,
    })
    expect(() => readJiraConfig(env('WB, 1AB'))).toThrow(/"1AB"/)
    expect(() => readJiraConfig(env('WB, A'))).toThrow(/"A"/)
    expect(() => readJiraConfig(env('WB) OR (X'))).toThrow(/"WB\) OR \(X"/)
    expect(readJiraConfig(env('WB, K_2'))?.projectKeys).toEqual(['WB', 'K_2'])
  })

  it('strips trailing slashes from the base URL', () => {
    const cfg = readJiraConfig({
      JIRA_BASE_URL: 'https://x.atlassian.net//',
      JIRA_PROJECT_KEYS: 'WB',
    })
    expect(cfg?.baseUrl).toBe('https://x.atlassian.net')
  })

  it('reads the custom field ids, empty when not configured', () => {
    const base = { JIRA_BASE_URL: 'https://x.atlassian.net', JIRA_PROJECT_KEYS: 'WB' }
    expect(readJiraConfig(base)?.fields).toEqual({
      repo: '',
      requirementRef: '',
      direction: '',
      project: '',
      line: '',
    })
    expect(
      readJiraConfig({
        ...base,
        JIRA_FIELD_REPO: 'customfield_10066',
        JIRA_FIELD_REQUIREMENT_REF: 'customfield_10067',
        JIRA_FIELD_DIRECTION: 'customfield_10068',
        JIRA_FIELD_PROJECT: ' customfield_10069 ',
        JIRA_FIELD_LINE: 'customfield_10070',
      })?.fields,
    ).toEqual({
      repo: 'customfield_10066',
      requirementRef: 'customfield_10067',
      direction: 'customfield_10068',
      // The workbench project and its line (design record 2026-11-04, §5.1).
      project: 'customfield_10069',
      line: 'customfield_10070',
    })
  })
})

describe('isJiraTicketId', () => {
  const cfg = readJiraConfig({ JIRA_BASE_URL: 'https://x.atlassian.net', JIRA_PROJECT_KEYS: 'WB' })

  it('accepts an id of a configured project', () => {
    expect(isJiraTicketId(cfg, 'WB-12')).toBe(true)
  })

  it.each(['ABC-1', '115', 'wb-1', 'WB-', 'WB-1x', 'XWB-1'])('rejects %s', (id) => {
    expect(isJiraTicketId(cfg, id)).toBe(false)
  })

  it('rejects everything when Jira is not configured', () => {
    expect(isJiraTicketId(null, 'WB-1')).toBe(false)
  })
})

describe('the internal prefix', () => {
  const env = { JIRA_BASE_URL: 'https://x.atlassian.net', JIRA_PROJECT_KEYS: 'WB,AIWB' }

  it('is never a Jira project key', () => {
    expect(() => readJiraConfig(env)).toThrow(/AIWB/)
  })

  it('leaves Jira unconfigured for a reader that must not fail', () => {
    expect(readJiraConfigOrNull(env)).toBeNull()
    expect(readJiraConfigOrNull({ ...env, JIRA_PROJECT_KEYS: 'WB' })?.projectKeys).toEqual(['WB'])
  })
})

describe('jiraAuthHeader', () => {
  it('is Basic base64(email:token)', () => {
    expect(jiraAuthHeader({ apiKey: 'a@b.c', apiSecret: 't' })).toBe(
      'Basic ' + Buffer.from('a@b.c:t').toString('base64'),
    )
  })
})
