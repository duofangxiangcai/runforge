import { Logger } from '@nestjs/common'
import type { FrappeDoc, FrappeRestClient } from '../connectors/frappe'
import type { SourceChange } from './kb-shape'
import { ErpNextArticleSourceReader, parseErpNextKbConfig } from './erpnext-article-source-reader'

const getFrom =
  (env: Record<string, string>) =>
  (key: string): string | undefined =>
    env[key]

const stubClient = (
  articles: FrappeDoc[],
  spy?: (doctype: string, filters?: Record<string, unknown>) => void,
): FrappeRestClient => ({
  getDoc: () => Promise.resolve({}),
  listDocs: (doctype, filters) => {
    spy?.(doctype, filters)
    return Promise.resolve(articles)
  },
  createDoc: () => Promise.resolve({}),
  updateDoc: () => Promise.resolve({}),
})

const drain = async (reader: ErpNextArticleSourceReader) => {
  const pull = await reader.pull()
  const changes: SourceChange[] = []
  for await (const c of pull.changes) {
    changes.push(c)
  }
  return { pull, changes }
}

describe('parseErpNextKbConfig', () => {
  it('falls back to ERPNEXT_BASE_URL when KB_ERPNEXT_BASE_URL is unset', () => {
    const cfg = parseErpNextKbConfig(
      getFrom({
        ERPNEXT_BASE_URL: 'https://erp.example/',
        KB_ERPNEXT_API_KEY: 'k',
        KB_ERPNEXT_API_SECRET: 's',
      }),
    )
    expect(cfg).toEqual({ baseUrl: 'https://erp.example', apiKey: 'k', apiSecret: 's' })
  })

  it('prefers KB_ERPNEXT_BASE_URL over ERPNEXT_BASE_URL', () => {
    const cfg = parseErpNextKbConfig(
      getFrom({
        ERPNEXT_BASE_URL: 'https://relay.example',
        KB_ERPNEXT_BASE_URL: 'https://kb.example',
        KB_ERPNEXT_API_KEY: 'k',
        KB_ERPNEXT_API_SECRET: 's',
      }),
    )
    expect(cfg?.baseUrl).toBe('https://kb.example')
  })

  describe('without a KB key of its own', () => {
    const GLOBAL = { ERPNEXT_API_KEY: 'gk', ERPNEXT_API_SECRET: 'gs' }
    const SAME_HOST = { ERPNEXT_BASE_URL: 'https://erp.example', ...GLOBAL }

    // The KB source is opted into by naming its base URL. Setting the relay's global key must not
    // switch it on as a side effect: production keeps it off on purpose until a read-only Helpdesk
    // agent account exists for it.
    it('stays off while KB_ERPNEXT_BASE_URL is unset, the global key notwithstanding', () => {
      expect(parseErpNextKbConfig(getFrom(SAME_HOST))).toBeNull()
    })

    it('reads with the global key from a KB_ERPNEXT_BASE_URL on the same host', () => {
      const cfg = parseErpNextKbConfig(
        getFrom({ ...SAME_HOST, KB_ERPNEXT_BASE_URL: 'https://ERP.example/' }),
      )
      expect(cfg).toEqual({ baseUrl: 'https://ERP.example', apiKey: 'gk', apiSecret: 'gs' })
    })

    // The global key is a credential for ERPNEXT_BASE_URL's host; a KB on another host never gets it.
    it('never sends it to a KB_ERPNEXT_BASE_URL on another host', () => {
      expect(
        parseErpNextKbConfig(getFrom({ ...SAME_HOST, KB_ERPNEXT_BASE_URL: 'https://kb.example' })),
      ).toBeNull()
    })

    // Never half of one pair and half of the other: that header authenticates as nobody.
    it('takes the global pair whole when the KB pair is incomplete, and says so', () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
      try {
        const cfg = parseErpNextKbConfig(
          getFrom({
            ...SAME_HOST,
            KB_ERPNEXT_BASE_URL: 'https://erp.example',
            KB_ERPNEXT_API_KEY: 'k',
          }),
        )
        expect(cfg).toMatchObject({ apiKey: 'gk', apiSecret: 'gs' })
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('KB_ERPNEXT_API_SECRET'))
        expect(JSON.stringify(warn.mock.calls)).not.toContain('"k"')
      } finally {
        warn.mockRestore()
      }
    })
  })

  it('prefers the KB key pair over the global ERPNext key', () => {
    const cfg = parseErpNextKbConfig(
      getFrom({
        ERPNEXT_BASE_URL: 'https://erp.example',
        KB_ERPNEXT_API_KEY: 'k',
        KB_ERPNEXT_API_SECRET: 's',
        ERPNEXT_API_KEY: 'gk',
        ERPNEXT_API_SECRET: 'gs',
      }),
    )
    expect(cfg).toMatchObject({ apiKey: 'k', apiSecret: 's' })
  })

  it('returns null when key or secret is missing', () => {
    expect(parseErpNextKbConfig(getFrom({ ERPNEXT_BASE_URL: 'https://erp.example' }))).toBeNull()
    expect(
      parseErpNextKbConfig(
        getFrom({ ERPNEXT_BASE_URL: 'https://erp.example', KB_ERPNEXT_API_KEY: 'k' }),
      ),
    ).toBeNull()
  })

  it('reads KB_ERPNEXT_LANG, and leaves the language to the articles when it is unset', () => {
    const env = {
      ERPNEXT_BASE_URL: 'https://erp.example',
      KB_ERPNEXT_API_KEY: 'k',
      KB_ERPNEXT_API_SECRET: 's',
    }
    expect(parseErpNextKbConfig(getFrom({ ...env, KB_ERPNEXT_LANG: 'de' }))?.lang).toBe('de')
    expect(parseErpNextKbConfig(getFrom(env))?.lang).toBeUndefined()
    // A typo has to stop the boot rather than reach the index as a language nothing can serve.
    expect(() => parseErpNextKbConfig(getFrom({ ...env, KB_ERPNEXT_LANG: 'deutsch' }))).toThrow(
      'KB_ERPNEXT_LANG',
    )
  })
})

const config: ErpNextKbConfigForTest = {
  baseUrl: 'https://erp.example',
  apiKey: 'k',
  apiSecret: 's',
}
type ErpNextKbConfigForTest = {
  baseUrl: string
  apiKey: string
  apiSecret: string
  lang?: 'de' | 'en' | 'zh'
}

const article = (over: Partial<FrappeDoc> = {}): FrappeDoc => ({
  name: 'how-to-pay',
  title: 'How to pay',
  content: '<h1>Pay</h1><p>Use <a href="https://x/sepa">SEPA</a>.</p>',
  modified: '2026-06-07 09:00:00.000000',
  status: 'Published',
  ...over,
})

describe('ErpNextArticleSourceReader', () => {
  it('lists only Published articles', async () => {
    const calls: { doctype: string; filters?: Record<string, unknown> }[] = []
    const reader = new ErpNextArticleSourceReader(
      config,
      stubClient([article()], (doctype, filters) => calls.push({ doctype, filters })),
    )
    await drain(reader)
    expect(calls).toContainEqual({ doctype: 'HD Article', filters: { status: 'Published' } })
  })

  it('groups each article under its category folder (path = [category name])', async () => {
    const byDoctype: FrappeRestClient = {
      getDoc: () => Promise.resolve({}),
      listDocs: (doctype) =>
        Promise.resolve(
          doctype === 'HD Article Category'
            ? [{ name: 'cat1', category_name: 'Getting Started' }]
            : [article({ category: 'cat1' })],
        ),
      createDoc: () => Promise.resolve({}),
      updateDoc: () => Promise.resolve({}),
    }
    const { changes } = await drain(new ErpNextArticleSourceReader(config, byDoctype))
    expect((changes[0] as { path?: string[] }).path).toEqual(['Getting Started'])
  })

  it('falls back to the source root (empty path) when the article has no category', async () => {
    const reader = new ErpNextArticleSourceReader(config, stubClient([article()]))
    const { changes } = await drain(reader)
    expect((changes[0] as { path?: string[] }).path).toEqual([])
  })

  it('maps an article to a SourceDocument with markdown body and erpnext source', async () => {
    const reader = new ErpNextArticleSourceReader(config, stubClient([article()]))
    const { pull, changes } = await drain(reader)
    expect(pull.mode).toBe('full')
    expect(changes).toHaveLength(1)
    expect(changes[0]).toMatchObject({
      id: 'erpnext:how-to-pay',
      source: 'erpnext',
      url: 'https://erp.example/app/hd-article/how-to-pay',
      sourceLang: 'en',
      title: { de: 'How to pay', en: 'How to pay', zh: 'How to pay' },
    })
    expect((changes[0] as { markdown: string }).markdown).toBe(
      '# Pay\n\nUse [SEPA](https://x/sepa).',
    )
  })

  // Every other fixture here is a one-article listing, which makes `toHaveLength(1)` above a property of
  // the input rather than of the mapping: a reader that projected only articles[0] would pass them all.
  it('maps every listed article, not just the first', async () => {
    const reader = new ErpNextArticleSourceReader(
      config,
      stubClient([article(), article({ name: 'refunds', title: 'Refunds' })]),
    )
    const { changes } = await drain(reader)
    expect(changes.map((c) => (c as { id: string }).id)).toEqual([
      'erpnext:how-to-pay',
      'erpnext:refunds',
    ])
  })

  it('short-circuits to unchanged when the listing fingerprint is unchanged', async () => {
    const reader = new ErpNextArticleSourceReader(config, stubClient([article()]))
    const first = await reader.pull()
    first.commit()
    const second = await reader.pull()
    expect(second.mode).toBe('unchanged')
  })

  // The language is decided per article (developer ruling 4 of 2026-09-17 on finding 39). Before it,
  // every article was indexed as English by a reader that had never read one, in a deployment whose
  // other corpus measured 252 German pages out of 273.
  //
  // The two bodies are real prose, not invented sentences, for the reason language.spec.ts gives:
  // invented prose only proves the detector reads invented prose. This deployment ingests no ERPNext
  // helpdesk, so they are the same real pages that file uses (a German page of the helm
  // documentation and an English page of the REACH-B2C setup), marked up as an HD Article body.
  describe('the language of an article', () => {
    const GERMAN_BODY =
      '<h1>Rancher-Katalog-Struktur</h1>' +
      '<p>Wie das HELM-Repo als Rancher-Chart-Katalog aufgebaut ist und wie das Install-Formular ' +
      'genutzt wird. Maßgeblich ist die Rancher-Doku, und das Repo folgt ihr exakt.</p>' +
      '<p>Der Verzeichnisname ist zugleich der Chart-Name in der Rancher-UI, weil Rancher den ' +
      'Katalog so liest, und der Name wird auch im Katalog angezeigt.</p>'
    const ENGLISH_BODY =
      '<h1>Keycloak tier-credential setup</h1>' +
      '<p>How to provision the Keycloak realm and client that the tier credential needs in an ' +
      'environment that has not run this stack before. A dedicated realm keeps the trust domain of ' +
      'the tier separate from the Keycloak that the other systems operate, which is what the ' +
      'decided requirement asks for.</p>'

    const langOf = async (
      content: string,
      cfg: ErpNextKbConfigForTest = config,
    ): Promise<string> => {
      const reader = new ErpNextArticleSourceReader(cfg, stubClient([article({ content })]))
      const { changes } = await drain(reader)
      return (changes[0] as { sourceLang: string }).sourceLang
    }

    it('indexes each article in the language that article is written in', async () => {
      expect(await langOf(GERMAN_BODY)).toBe('de')
      // The English case is the anti-vacuity half: a reader that answered 'de' for everything would
      // pass the line above on its own.
      expect(await langOf(ENGLISH_BODY)).toBe('en')
    })

    it('lets KB_ERPNEXT_LANG pin the helpdesk, whatever the articles look like', async () => {
      expect(await langOf(GERMAN_BODY, { ...config, lang: 'zh' })).toBe('zh')
    })

    it('keeps English for an article that carries no profilable prose', async () => {
      // A stub has no sentence to read, so nothing is known about it and it keeps the value it had
      // before detection existed rather than being assigned a language on no evidence.
      expect(await langOf('<h1>Pay</h1><p>TBD</p>')).toBe('en')
    })
  })

  it('re-pulls full when an article was modified', async () => {
    let arts = [article()]
    const client: FrappeRestClient = {
      getDoc: () => Promise.resolve({}),
      listDocs: () => Promise.resolve(arts),
      createDoc: () => Promise.resolve({}),
      updateDoc: () => Promise.resolve({}),
    }
    const reader = new ErpNextArticleSourceReader(config, client)
    ;(await reader.pull()).commit()
    arts = [article({ modified: '2026-06-08 10:00:00.000000' })]
    expect((await reader.pull()).mode).toBe('full')
  })
})
