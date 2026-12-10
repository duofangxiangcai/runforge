import { parsePluginKbConfigs } from './plugin-kb-config'

function envGetter(map: Record<string, string>): (key: string) => string | undefined {
  return (key) => map[key]
}

describe('parsePluginKbConfigs', () => {
  it('returns [] when no plugin-KBs are configured', () => {
    expect(parsePluginKbConfigs(envGetter({}))).toEqual([])
  })

  it('parses one KB with defaults when only REPO is set', () => {
    const [pk] = parsePluginKbConfigs(
      envGetter({ KB_PLUGIN_KBS: 'pk', KB_PLUGIN_KB_PK_REPO: '/repos/paradise-knowledge/' }),
    )
    expect(pk).toEqual({
      id: 'pk',
      label: 'pk',
      repoPath: '/repos/paradise-knowledge',
      contentRoots: ['projects', 'topics'],
      excludeDirs: ['plugin', 'tooling', 'scripts', 'init', '.claude-plugin'],
      sourceLang: 'de',
      urlBase: undefined,
      pluginId: 'pk',
      researchAgent: undefined,
      modes: ['ingested', 'cli'],
    })
  })

  it('honors overrides and skips a KB with no REPO', () => {
    const configs = parsePluginKbConfigs(
      envGetter({
        KB_PLUGIN_KBS: 'pk, reach',
        KB_PLUGIN_KB_PK_REPO: '/repos/pk',
        KB_PLUGIN_KB_PK_LABEL: 'Paradise Knowledge',
        KB_PLUGIN_KB_PK_CONTENT_ROOTS: 'projects',
        KB_PLUGIN_KB_PK_LANG: 'en',
        KB_PLUGIN_KB_PK_URL_BASE: 'https://bitbucket.example.com/x',
        // reach has no REPO → dropped
      }),
    )
    expect(configs).toHaveLength(1)
    expect(configs[0]).toMatchObject({
      id: 'pk',
      label: 'Paradise Knowledge',
      contentRoots: ['projects'],
      sourceLang: 'en',
      urlBase: 'https://bitbucket.example.com/x',
    })
  })

  // LANG was cast straight to the union, so anything at all became a `ContractLang`. It is not a
  // cosmetic typo: `source_lang` has no CHECK constraint, so the value persists and round-trips, and
  // `toContractDoc` then emits `body: { 'german; DROP': … }` — a `Partial<Record<ContractLang, …>>`
  // with a key outside the union. `tsc` reports the field present, every consumer reading
  // `body.de|en|zh` gets `undefined`, and that plugin-KB's documents render blank in the reader while
  // search keeps returning them. Rejected at parse time, the way parseDocsSources rejects `kind`.
  it.each(['german; DROP', 'EN', 'fr', 'de,en', ' '])(
    'refuses a LANG outside the contract union (%p)',
    (lang) => {
      expect(() =>
        parsePluginKbConfigs(
          envGetter({
            KB_PLUGIN_KBS: 'pk',
            KB_PLUGIN_KB_PK_REPO: '/repos/pk',
            KB_PLUGIN_KB_PK_LANG: lang,
          }),
        ),
      ).toThrow(/KB_PLUGIN_KB_PK_LANG/)
    },
  )

  it.each(['de', 'en', 'zh'])('accepts every language the contract actually has (%p)', (lang) => {
    // Anti-vacuity for the rejection above: the guard rejects what is outside the union, not
    // everything that is not the default.
    const [pk] = parsePluginKbConfigs(
      envGetter({
        KB_PLUGIN_KBS: 'pk',
        KB_PLUGIN_KB_PK_REPO: '/repos/pk',
        KB_PLUGIN_KB_PK_LANG: lang,
      }),
    )
    expect(pk.sourceLang).toBe(lang)
  })

  it('still defaults to de when LANG is absent entirely', () => {
    // An unset key is not a bad value — the default has to survive the guard.
    const [pk] = parsePluginKbConfigs(
      envGetter({ KB_PLUGIN_KBS: 'pk', KB_PLUGIN_KB_PK_REPO: '/repos/pk' }),
    )
    expect(pk.sourceLang).toBe('de')
  })

  it('names the offending KB, so an operator with several knows which one to fix', () => {
    expect(() =>
      parsePluginKbConfigs(
        envGetter({
          KB_PLUGIN_KBS: 'pk, reach',
          KB_PLUGIN_KB_PK_REPO: '/repos/pk',
          KB_PLUGIN_KB_REACH_REPO: '/repos/reach',
          KB_PLUGIN_KB_REACH_LANG: 'english',
        }),
      ),
    ).toThrow(/KB_PLUGIN_KB_REACH_LANG.*de \| en \| zh/)
  })
})
