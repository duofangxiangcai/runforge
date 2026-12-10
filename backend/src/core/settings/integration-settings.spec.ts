import { CATALOGUE, isSettingKey, type SettingKey } from './integration-settings.catalogue'
import { effectiveSecrets, IntegrationSettings, type SettingRow } from './integration-settings'

const row = (key: SettingKey, value: string): SettingRow => ({
  key,
  value,
  updatedAt: '2026-10-21T00:00:00.000Z',
  updatedBy: 'admin',
})

describe('IntegrationSettings', () => {
  it('falls back to env when no row exists', () => {
    const s = new IntegrationSettings([], { GITLAB_TOKEN: 'from-env' })
    expect(s.get('GITLAB_TOKEN')).toBe('from-env')
    expect(s.source('GITLAB_TOKEN')).toBe('environment')
  })
  it('a row wins over env, and an empty row means explicitly unset', () => {
    const s = new IntegrationSettings([row('GITLAB_TOKEN', '')], { GITLAB_TOKEN: 'from-env' })
    expect(s.get('GITLAB_TOKEN')).toBeUndefined()
    expect(s.source('GITLAB_TOKEN')).toBe('page')
    expect(s.env().GITLAB_TOKEN).toBeUndefined()
  })
  it('env() overlays only catalogued keys and keeps every other variable', () => {
    const s = new IntegrationSettings([row('GITLAB_BASE_URL', 'https://g.example')], {
      DB_HOST: 'db',
      GITLAB_BASE_URL: 'https://old',
    })
    expect(s.env()).toMatchObject({ DB_HOST: 'db', GITLAB_BASE_URL: 'https://g.example' })
  })
  it('apply/remove bump version, notify with the changed key, and invalidate env()', () => {
    const s = new IntegrationSettings([], {})
    const seen: string[][] = []
    s.onChange((k) => seen.push(k))
    const v0 = s.version
    s.apply(row('GITLAB_GROUP', 'example'))
    expect(s.env().GITLAB_GROUP).toBe('example')
    s.remove('GITLAB_GROUP')
    expect(s.env().GITLAB_GROUP).toBeUndefined()
    expect(s.version).toBe(v0 + 2)
    expect(seen).toEqual([['GITLAB_GROUP'], ['GITLAB_GROUP']])
  })
  it('meta and unset source', () => {
    const s = new IntegrationSettings([row('GITLAB_GROUP', 'g')], {})
    expect(s.meta('GITLAB_GROUP')).toEqual({
      updatedAt: '2026-10-21T00:00:00.000Z',
      updatedBy: 'admin',
    })
    expect(s.meta('GITLAB_TOKEN')).toBeUndefined()
    expect(s.source('GITLAB_TOKEN')).toBe('unset')
  })
  it('isSettingKey refuses prototype names and keys outside the catalogue', () => {
    for (const k of [
      'constructor',
      '__proto__',
      'DB_PASSWORD',
      'CONNECTOR_SECRET_KEY',
      'OIDC_CLIENT_SECRET',
    ]) {
      expect(isSettingKey(k)).toBe(false)
    }
  })
  it('catalogue: secret flag and group follow the naming rule', () => {
    expect(CATALOGUE.KB_ERPNEXT_API_KEY).toMatchObject({ secret: true, group: 'erpnext' })
    expect(CATALOGUE.GITLAB_BASE_URL).toMatchObject({ secret: false, group: 'gitlab' })
    expect(CATALOGUE.WORKFLOW_ERPNEXT_WEBHOOK_SECRET).toMatchObject({
      secret: true,
      group: 'erpnext',
    })
  })
  // The deployment's own ERPNext key, used for anyone without a personal credential. Sent to the
  // relay's ERPNext and nowhere else: the KB reader borrows it only for that same host.
  it('catalogue: the global ERPNext key is a secret bound to ERPNEXT_BASE_URL', () => {
    for (const key of ['ERPNEXT_API_KEY', 'ERPNEXT_API_SECRET'] as const) {
      expect(CATALOGUE[key]).toMatchObject({
        secret: true,
        group: 'erpnext',
        boundBy: [['ERPNEXT_BASE_URL']],
      })
    }
  })
  it('validators reuse the boot parsers', () => {
    expect(CATALOGUE.GITLAB_BASE_URL.validate!('not a url')).toBeDefined()
    expect(CATALOGUE.GITLAB_BASE_URL.validate!('https://g.example')).toBeUndefined()
    expect(
      CATALOGUE.HARNESS_REPO_URL_TEMPLATE.validate!('https://g.example/{repo}.git'),
    ).toBeUndefined()
    expect(CATALOGUE.HARNESS_REPO_URL_TEMPLATE.validate!('https://g.example/')).toBeDefined()
    expect(CATALOGUE.GITLAB_KPI_KW.validate!('0')).toBeDefined()
    expect(CATALOGUE.GITLAB_KPI_KW.validate!('4')).toBeUndefined()
    expect(CATALOGUE.KB_GITLAB_LANG.validate!('xx')).toContain('KB_GITLAB_LANG')
    expect(CATALOGUE.KB_GITLAB_PROJECTS.validate!('a/b@main,c/d')).toBeUndefined()
    expect(CATALOGUE.KB_GITLAB_PROJECTS.validate!('a/b,a/b')).toContain('listed twice')
    expect(CATALOGUE.KB_GITLAB_PROJECT_SETTINGS.validate!('{"a/b":{"lang":"de"}}')).toBeUndefined()
    expect(CATALOGUE.KB_GITLAB_PROJECT_SETTINGS.validate!('{oops')).toContain('not valid JSON')
  })
  it('effectiveSecrets lists every secret seen since boot, page and env alike, and skips empty ones', () => {
    const s = new IntegrationSettings(
      [row('GITLAB_TOKEN', 'page-token'), row('LADDER_GITLAB_TOKEN', '')],
      {
        LADDER_GITLAB_TOKEN: 'reset-on-the-page',
        KB_ERPNEXT_API_KEY: 'env-key',
        GITLAB_BASE_URL: 'https://not-a-secret',
      },
    )
    // The env value a page row overrides stays redacted: a running Pod may still print it.
    expect(effectiveSecrets(s).sort()).toEqual(['env-key', 'page-token', 'reset-on-the-page'])
  })
  it('effectiveSecrets keeps a token rotated away on the page', () => {
    const s = new IntegrationSettings([], { GITLAB_TOKEN: 'env-token-0001' })
    s.apply(row('GITLAB_TOKEN', 'page-token-0002'))
    s.apply(row('GITLAB_TOKEN', 'page-token-0003'))
    s.remove('GITLAB_TOKEN')
    s.apply(row('GITLAB_BASE_URL', 'https://not-a-secret.example'))
    expect(effectiveSecrets(s).sort()).toEqual([
      'env-token-0001',
      'page-token-0002',
      'page-token-0003',
    ])
  })

  it('every validating key refuses a bad value and accepts a good one', () => {
    const cases: [SettingKey, string, string][] = [
      ['GITLAB_BASE_URL', 'ftp://g.example', 'https://g.example'],
      ['MR_REVIEW_OCR_CLONE_BASE_URL', 'g.example', 'https://g.example'],
      ['ERPNEXT_BASE_URL', 'https://u:p@erp.example', 'https://erp.example'],
      ['KB_ERPNEXT_BASE_URL', 'nope', 'http://erp.example:8000'],
      ['GITLAB_KPI_SINCE_DAYS', '-1', '30'],
      ['GITLAB_KPI_KW', 'x', '12'],
      ['WORKFLOW_GITLAB_MERGE_TIMEOUT_MS', '0', '60000'],
      ['KB_GITLAB_LANG', 'xx', 'de'],
      ['KB_ERPNEXT_LANG', 'xx', 'en'],
      ['KB_GITLAB_PROJECT', 'a/b,a/b', 'a/b'],
      ['KB_GITLAB_PROJECTS', 'a/b,a/b', 'a/b,c/d@main'],
      ['KB_GITLAB_PROJECT_SETTINGS', '[', '{}'],
      ['HARNESS_REPO_URL_TEMPLATE', 'https://g.example/x.git', 'https://g.example/{repo}.git'],
    ]
    for (const [key, bad, good] of cases) {
      expect([key, CATALOGUE[key].validate!(bad)]).toEqual([key, expect.any(String)])
      expect([key, CATALOGUE[key].validate!(good)]).toEqual([key, undefined])
    }
  })

  it('whitespace-only values are unset, from a row and from env alike', () => {
    const s = new IntegrationSettings([row('GITLAB_GROUP', '   ')], { GITLAB_TOKEN: ' \t ' })
    expect(s.get('GITLAB_GROUP')).toBeUndefined()
    expect(s.get('GITLAB_TOKEN')).toBeUndefined()
    expect(s.source('GITLAB_TOKEN')).toBe('unset')
    expect(effectiveSecrets(s)).toEqual([])
  })

  it('remove without a row bumps no version and notifies nobody', () => {
    const s = new IntegrationSettings([], { GITLAB_GROUP: 'env' })
    const seen = jest.fn()
    s.onChange(seen)
    s.remove('GITLAB_GROUP')
    expect(s.version).toBe(0)
    expect(seen).not.toHaveBeenCalled()
    expect(s.get('GITLAB_GROUP')).toBe('env')
  })

  it('re-applying the row already held bumps no version', () => {
    const s = new IntegrationSettings([], {})
    s.apply(row('GITLAB_GROUP', 'g'))
    const v = s.version
    s.apply(row('GITLAB_GROUP', 'g'))
    expect(s.version).toBe(v)
  })

  it('onChange returns an unsubscribe that stops the notifications', () => {
    const s = new IntegrationSettings([], {})
    const seen = jest.fn()
    const off = s.onChange(seen)
    s.apply(row('GITLAB_GROUP', 'a'))
    off()
    s.apply(row('GITLAB_GROUP', 'b'))
    expect(seen).toHaveBeenCalledTimes(1)
  })

  it('env() is frozen: a caller cannot change what every other caller reads', () => {
    const s = new IntegrationSettings([], { GITLAB_GROUP: 'g' })
    const env = s.env()
    expect(() => {
      env.GITLAB_GROUP = 'changed'
    }).toThrow(TypeError)
    expect(s.env().GITLAB_GROUP).toBe('g')
  })

  it('an unrestored secret fails closed: undefined, never the env value, until saved or reset', () => {
    const s = new IntegrationSettings([], { WORKFLOW_GITLAB_TOKEN: 'env-token' })
    s.markUnrestored('WORKFLOW_GITLAB_TOKEN', 'undecryptable')
    expect(s.get('WORKFLOW_GITLAB_TOKEN')).toBeUndefined()
    expect(s.env().WORKFLOW_GITLAB_TOKEN).toBeUndefined()
    expect(s.source('WORKFLOW_GITLAB_TOKEN')).toBe('unrestored')
    expect(s.unrestoredReason('WORKFLOW_GITLAB_TOKEN')).toBe('undecryptable')
    s.remove('WORKFLOW_GITLAB_TOKEN')
    expect(s.get('WORKFLOW_GITLAB_TOKEN')).toBe('env-token')
    expect(s.unrestoredReason('WORKFLOW_GITLAB_TOKEN')).toBeUndefined()
    s.markUnrestored('WORKFLOW_GITLAB_TOKEN', 'key-missing')
    s.apply(row('WORKFLOW_GITLAB_TOKEN', 'page-token'))
    expect(s.source('WORKFLOW_GITLAB_TOKEN')).toBe('page')
    expect(s.get('WORKFLOW_GITLAB_TOKEN')).toBe('page-token')
  })

  it('binding: a secret is sent to the origin of each destination, the first key set winning', () => {
    const s = new IntegrationSettings([], {
      GITLAB_BASE_URL: 'https://gl.example/gitlab',
      KB_WIKI_BASE_URL: 'https://wiki.example',
      HARNESS_REPO_URL_TEMPLATE: 'https://forge.example/group/{repo}.git',
      MR_REVIEW_OCR_CLONE_BASE_URL: 'http://gitlab.internal:8080',
      ERPNEXT_BASE_URL: 'https://erp.example',
      LADDER_GITLAB_BASE_URL: 'https://legacy.example',
    })
    expect(s.presentedTo('GITLAB_TOKEN')).toEqual([
      'http://gitlab.internal:8080',
      'https://gl.example',
    ])
    expect(s.presentedTo('KB_WIKI_WRITE_TOKEN')).toEqual(['https://wiki.example'])
    expect(s.presentedTo('HARNESS_REPO_READ_TOKEN')).toEqual([
      'https://forge.example',
      'https://gl.example',
    ])
    expect(s.presentedTo('KB_ERPNEXT_API_KEY')).toEqual(['https://erp.example'])
    expect(
      s.presentedTo('KB_ERPNEXT_API_KEY', {
        key: 'KB_ERPNEXT_BASE_URL',
        value: 'https://kb.example',
      }),
    ).toEqual(['https://kb.example'])
    expect(s.presentedTo('WORKFLOW_WEBHOOK_SECRET')).toEqual([])
    // GITLAB_BASE_URL wins over the deprecated key; explicitly unset on the page, the key is used.
    expect(s.presentedTo('LADDER_GITLAB_TOKEN')).toEqual(['https://gl.example'])
    s.apply(row('GITLAB_BASE_URL', ''))
    expect(s.presentedTo('LADDER_GITLAB_TOKEN')).toEqual(['https://legacy.example'])
  })

  it('an env secret is bound to its env origins; a row or a confirmed rebind records its own', () => {
    const s = new IntegrationSettings([], {
      GITLAB_BASE_URL: 'https://Old.example/gitlab',
      GITLAB_TOKEN: 't',
      KB_ERPNEXT_API_KEY: 'k',
      ERPNEXT_BASE_URL: 'https://erp.example',
    })
    expect(s.boundTo('GITLAB_TOKEN')).toEqual(['https://old.example'])
    expect(s.boundTo('KB_ERPNEXT_API_KEY')).toEqual(['https://erp.example'])
    expect(s.boundTo('WORKFLOW_WEBHOOK_SECRET')).toBeUndefined()
    s.apply(row('GITLAB_BASE_URL', 'https://new.example'))
    expect(s.presentedTo('GITLAB_TOKEN')).toEqual(['https://new.example'])
    expect(s.boundTo('GITLAB_TOKEN')).toEqual(['https://old.example'])
    s.bind('GITLAB_TOKEN', 'https://new.example https://ocr.example')
    expect(s.boundTo('GITLAB_TOKEN')).toEqual(['https://new.example', 'https://ocr.example'])
    s.apply({ ...row('GITLAB_REVIEW_TOKEN', 'r'), boundOrigin: 'https://third.example' })
    expect(s.boundTo('GITLAB_REVIEW_TOKEN')).toEqual(['https://third.example'])
  })

  it('a configured secret sent somewhere without a binding is listed to be stamped', () => {
    const s = new IntegrationSettings(
      [row('GITLAB_BASE_URL', 'https://gl.example'), row('KB_GITLAB_TOKEN', 'page-token')],
      { WORKFLOW_GITLAB_TOKEN: 'env-token', GITLAB_REVIEW_TOKEN: '' },
    )
    // A page row without a recorded binding is unbound, as is an env token without an env host.
    expect(s.boundTo('KB_GITLAB_TOKEN')).toBeUndefined()
    expect(s.unbound()).toEqual([
      { key: 'WORKFLOW_GITLAB_TOKEN', origin: 'https://gl.example' },
      { key: 'KB_GITLAB_TOKEN', origin: 'https://gl.example' },
    ])
    s.bind('KB_GITLAB_TOKEN', 'https://gl.example')
    expect(s.unbound().map((b) => b.key)).toEqual(['WORKFLOW_GITLAB_TOKEN'])
  })
})
