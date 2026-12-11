import { DEPRECATED_GITLAB_BASE_URL_KEYS } from '../gitlab/gitlab-base-url'
import { CATALOGUE, SETTING_KEYS, isSettingKey } from './integration-settings.catalogue'

describe('integration settings catalogue', () => {
  it('every secret key refuses a value with a space or a line break and never echoes it', () => {
    const secrets = SETTING_KEYS.filter((k) => CATALOGUE[k].secret)
    expect(secrets.length).toBeGreaterThan(0)
    for (const key of secrets) {
      const validate = CATALOGUE[key].validate!
      expect(validate('glpat-Abc_123.x~')).toBeUndefined()
      for (const bad of ['glpat abc', 'glpat\nabc', 'glpat\tabc', 'tokenΩ']) {
        const message = validate(bad)
        expect(message).toContain(key)
        expect(message).not.toContain('glpat')
      }
    }
  })

  it('catalogues the ticket sources in their own group, none of them a secret', () => {
    const keys = SETTING_KEYS.filter((k) => CATALOGUE[k].group === 'tickets')
    expect(keys).toEqual([
      'JIRA_BASE_URL',
      'JIRA_PROJECT_KEYS',
      'JIRA_FIELD_REPO',
      'JIRA_FIELD_REQUIREMENT_REF',
      'JIRA_FIELD_DIRECTION',
      'JIRA_FIELD_PROJECT',
      'JIRA_FIELD_LINE',
      'INTERNAL_TICKETS_ENABLED',
    ])
    expect(keys.some((k) => CATALOGUE[k].secret)).toBe(false)
    expect(CATALOGUE.JIRA_PROJECT_KEYS.validate!('wb, KAN')).toBeUndefined()
    expect(CATALOGUE.JIRA_PROJECT_KEYS.validate!('WB,AIWB')).toMatch(/AIWB/)
    expect(CATALOGUE.JIRA_PROJECT_KEYS.validate!('W-B')).toMatch(/not a Jira project key/)
    expect(CATALOGUE.INTERNAL_TICKETS_ENABLED.validate!('true')).toBeUndefined()
    expect(CATALOGUE.INTERNAL_TICKETS_ENABLED.validate!('1')).toBeDefined()
    expect(CATALOGUE.JIRA_BASE_URL.validate!('https://u:p@x.atlassian.net')).toBeDefined()
  })

  it('catalogues the wiki keys: two secret tokens, a validated base URL and the wiki names', () => {
    expect(CATALOGUE.KB_WIKI_READ_TOKEN).toMatchObject({ secret: true, group: 'gitlab' })
    expect(CATALOGUE.KB_WIKI_WRITE_TOKEN).toMatchObject({ secret: true, group: 'gitlab' })
    expect(CATALOGUE.KB_WIKI_BRANCH).toMatchObject({ secret: false, group: 'gitlab' })
    expect(CATALOGUE.KB_WRITE_GENERAL_WIKI).toMatchObject({ secret: false, group: 'gitlab' })
    expect(CATALOGUE.KB_WIKI_BASE_URL.validate!('https://wiki.example')).toBeUndefined()
    expect(CATALOGUE.KB_WIKI_BASE_URL.validate!('not a url')).toBeDefined()
    expect(CATALOGUE.KB_WIKI_BASE_URL.validate!('https://u:p@wiki.example')).toContain(
      'must not carry credentials',
    )
    expect(
      CATALOGUE.KB_PROJECT_WIKIS.validate!('tv=workbench-demo/tv-wiki,abo=workbench-demo/abo'),
    ).toBeUndefined()
    expect(CATALOGUE.KB_PROJECT_WIKIS.validate!('tv')).toContain('is not project=wiki')
  })

  // A new secret cannot be forgotten: it declares where it is sent, or it is a received webhook
  // secret. Every destination names a catalogued key or an env-only deprecated GitLab key.
  it('every secret declares the hosts it is sent to, except the webhook secrets', () => {
    for (const key of SETTING_KEYS) {
      const { secret, boundBy } = CATALOGUE[key]
      if (!secret || key.endsWith('_WEBHOOK_SECRET')) {
        expect([key, boundBy]).toEqual([key, undefined])
        continue
      }
      expect([key, boundBy?.length]).toEqual([key, expect.any(Number)])
      for (const name of boundBy!.flat()) {
        expect(
          isSettingKey(name) ||
            (DEPRECATED_GITLAB_BASE_URL_KEYS as readonly string[]).includes(name),
        ).toBe(true)
      }
    }
    expect(CATALOGUE.KB_WIKI_WRITE_TOKEN.boundBy).toEqual([['KB_WIKI_BASE_URL']])
    expect(CATALOGUE.HARNESS_REPO_READ_TOKEN.boundBy).toEqual([
      ['GITLAB_BASE_URL', 'HARNESS_GITLAB_BASE_URL'],
      ['HARNESS_REPO_URL_TEMPLATE'],
    ])
    expect(CATALOGUE.GITLAB_TOKEN.boundBy).toEqual([
      ['GITLAB_BASE_URL'],
      ['MR_REVIEW_OCR_CLONE_BASE_URL'],
    ])
  })

  it('the key list cannot be mutated', () => {
    expect(Object.isFrozen(SETTING_KEYS)).toBe(true)
  })
})
