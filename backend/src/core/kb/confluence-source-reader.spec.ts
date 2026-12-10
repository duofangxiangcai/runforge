import {
  ConfluenceSourceReader,
  parseConfluenceKbConfig,
  parseSelection,
  selectionDigest,
  type ConfluenceKbConfig,
} from './confluence-source-reader'
import { confluenceAuthHeader } from '../../connector-credentials/connector-credential'
import { type SourceChange, type SourceDocument } from './kb-shape'

const getFrom =
  (env: Record<string, string>) =>
  (key: string): string | undefined =>
    env[key]

const ENV = {
  KB_CONFLUENCE_BASE_URL: 'https://example-company.atlassian.net/',
  KB_CONFLUENCE_TOKEN: 'tok-123',
}

describe('parseConfluenceKbConfig', () => {
  it('parses a full config and strips the trailing slash', () => {
    const cfg = parseConfluenceKbConfig(getFrom(ENV))
    expect(cfg).toEqual({
      baseUrl: 'https://example-company.atlassian.net',
      token: 'tok-123',
      concurrency: 3,
    })
  })

  it('returns null when any required field is missing', () => {
    expect(parseConfluenceKbConfig(getFrom({ ...ENV, KB_CONFLUENCE_TOKEN: '' }))).toBeNull()
    expect(parseConfluenceKbConfig(getFrom({}))).toBeNull()
  })

  it('honours KB_REFRESH_CONCURRENCY', () => {
    const cfg = parseConfluenceKbConfig(getFrom({ ...ENV, KB_REFRESH_CONCURRENCY: '8' }))
    expect(cfg?.concurrency).toBe(8)
  })

  it('reads KB_CONFLUENCE_LANG, and leaves the language to the pages when it is unset', () => {
    expect(parseConfluenceKbConfig(getFrom({ ...ENV, KB_CONFLUENCE_LANG: 'de' }))?.lang).toBe('de')
    expect(parseConfluenceKbConfig(getFrom(ENV))?.lang).toBeUndefined()
    // A typo has to stop the boot rather than reach the index as a language nothing can serve.
    expect(() =>
      parseConfluenceKbConfig(getFrom({ ...ENV, KB_CONFLUENCE_LANG: 'deutsch' })),
    ).toThrow('KB_CONFLUENCE_LANG')
  })
})

const ALL = parseSelection('*')!
const config: ConfluenceKbConfig = {
  baseUrl: 'https://example.atlassian.net',
  token: 'tok-123',
  concurrency: 3,
  selection: ALL,
  approvedSelection: selectionDigest(ALL),
}
const WIKI = 'https://example.atlassian.net/wiki/rest/api'

interface Route {
  body: unknown
  status?: number
}

// Fake `fetch` keyed by URL prefix (longest prefix wins); records calls so auth can be asserted.
function fakeFetch(routes: Record<string, Route>) {
  const calls: { url: string; headers: Record<string, string> }[] = []
  const fn = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> })
    const match = Object.entries(routes)
      .filter(([prefix]) => url.startsWith(prefix))
      .sort(([a], [b]) => b.length - a.length)[0]?.[1]
    if (!match) {
      return Promise.resolve(new Response('not found', { status: 404 }))
    }
    return Promise.resolve(
      new Response(JSON.stringify(match.body), { status: match.status ?? 200 }),
    )
  }
  return { fn: fn as typeof fetch, calls }
}

// Two spaces, each with BOTH content types, and one listing that returns more than one result:
// "DEV" with two pages (101 v2, 102 v1) and one blogpost (202 v1), "OPS" with one page (301 v1) and
// one blogpost (302 v1). Three fan-outs meet here and each needs its own second element to be
// observable — the spaces loop, the two per-space `listContent` calls (page AND blogpost: giving the
// second space only pages makes "every space, both types" indistinguishable from "blogposts of
// spaces[0]"), and the result loop inside one `listContent` page. The pagination test below only pins
// how `listSpaces` walks its pages, not that every listed space is then read in full.
function corpusRoutes(pageVersion = 2): Record<string, Route> {
  return {
    [`${WIKI}/space`]: {
      body: {
        results: [
          { key: 'DEV', name: 'Dev Space' },
          { key: 'OPS', name: 'Ops Space' },
        ],
      },
    },
    [`${WIKI}/content?spaceKey=OPS&type=page`]: {
      body: {
        results: [
          {
            id: '301',
            title: 'Runbook',
            version: { number: 1 },
            _links: { webui: '/spaces/OPS/pages/301/Runbook' },
          },
        ],
      },
    },
    [`${WIKI}/content?spaceKey=OPS&type=blogpost`]: {
      body: {
        results: [
          {
            id: '302',
            title: 'Incident review',
            version: { number: 1 },
            _links: { webui: '/spaces/OPS/blog/302' },
          },
        ],
      },
    },
    [`${WIKI}/content/301`]: {
      body: {
        title: 'Runbook',
        body: { storage: { value: '<p>Restart the pod</p>' } },
        version: { when: '2026-07-18T10:00:00.000Z' },
        ancestors: [],
        _links: { webui: '/spaces/OPS/pages/301/Runbook' },
      },
    },
    [`${WIKI}/content/302`]: {
      body: {
        title: 'Incident review',
        body: { storage: { value: '<p>Postmortem of the outage</p>' } },
        version: { when: '2026-07-17T10:00:00.000Z' },
        ancestors: [],
        _links: { webui: '/spaces/OPS/blog/302' },
      },
    },
    [`${WIKI}/content?spaceKey=DEV&type=page`]: {
      body: {
        results: [
          {
            id: '101',
            title: 'Onboarding',
            version: { number: pageVersion },
            _links: { webui: '/spaces/DEV/pages/101/Onboarding' },
          },
          {
            id: '102',
            title: 'Coding standard',
            version: { number: 1 },
            _links: { webui: '/spaces/DEV/pages/102/Coding-standard' },
          },
        ],
      },
    },
    [`${WIKI}/content?spaceKey=DEV&type=blogpost`]: {
      body: {
        results: [
          {
            id: '202',
            title: 'Release notes',
            version: { number: 1 },
            _links: { webui: '/spaces/DEV/blog/202' },
          },
        ],
      },
    },
    [`${WIKI}/content/102`]: {
      body: {
        title: 'Coding standard',
        body: { storage: { value: '<p>Two spaces, no semicolons</p>' } },
        version: { when: '2026-07-21T10:00:00.000Z' },
        ancestors: [],
        _links: { webui: '/spaces/DEV/pages/102/Coding-standard' },
      },
    },
    [`${WIKI}/content/101`]: {
      body: {
        title: 'Onboarding',
        body: { storage: { value: '<h1>Onboarding</h1><p>Welcome</p>' } },
        version: { when: '2026-07-20T10:00:00.000Z' },
        ancestors: [{ title: 'Handbook' }],
        _links: { webui: '/spaces/DEV/pages/101/Onboarding' },
      },
    },
    [`${WIKI}/content/202`]: {
      body: {
        title: 'Release notes',
        body: { storage: { value: '<p>v1 shipped</p>' } },
        version: { when: '2026-07-19T10:00:00.000Z' },
        ancestors: [],
        _links: { webui: '/spaces/DEV/blog/202' },
      },
    },
  }
}

async function drain(
  reader: ConfluenceSourceReader,
): Promise<{ mode: string; changes: SourceChange[] }> {
  const pull = await reader.pull()
  const changes: SourceChange[] = []
  for await (const change of pull.changes) {
    changes.push(change)
  }
  pull.commit()
  return { mode: pull.mode, changes }
}

// `docs.find(...)!` reports a miss as "Cannot read properties of undefined" three lines later; this
// says which document is missing instead.
function docById(docs: SourceDocument[], id: string): SourceDocument {
  const doc = docs.find((d) => d.id === id)
  if (!doc) {
    throw new Error(`no document ${id} in [${docs.map((d) => d.id).join(', ')}]`)
  }
  return doc
}

describe('the selection', () => {
  it('parses spaces, pages and the explicit wildcard, and refuses anything else', () => {
    expect(parseSelection(' DEV, OPS:123 ,')).toEqual({
      spaces: ['DEV'],
      pages: [{ spaceKey: 'OPS', id: '123' }],
      all: false,
    })
    expect(parseSelection('*')?.all).toBe(true)
    expect(parseSelection('')).toBeUndefined()
    expect(() => parseSelection('DEV:abc')).toThrow('KB_CONFLUENCE_SELECTION')
  })

  it('digests the same selection to the same value whatever the order', () => {
    expect(selectionDigest(parseSelection('B,A')!)).toBe(selectionDigest(parseSelection('A,B,A')!))
    expect(selectionDigest(parseSelection('A')!)).not.toBe(selectionDigest(parseSelection('A,B')!))
  })

  it('reads the selection and the approval from the environment', () => {
    const cfg = parseConfluenceKbConfig(
      getFrom({ ...ENV, KB_CONFLUENCE_SELECTION: 'DEV', KB_CONFLUENCE_APPROVED_SELECTION: 'abc' }),
    )
    expect(cfg?.selection?.spaces).toEqual(['DEV'])
    expect(cfg?.approvedSelection).toBe('abc')
  })
})

describe('ConfluenceSourceReader first-import gate', () => {
  it('refuses a pull when nothing is selected', async () => {
    const { fn, calls } = fakeFetch(corpusRoutes())
    const reader = new ConfluenceSourceReader({ ...config, selection: undefined }, fn)
    await expect(reader.pull()).rejects.toThrow('nothing is selected')
    expect(calls).toHaveLength(0)
  })

  it('refuses an unapproved selection, names the digest and imports no body', async () => {
    const { fn, calls } = fakeFetch(corpusRoutes())
    const reader = new ConfluenceSourceReader({ ...config, approvedSelection: undefined }, fn)
    await expect(reader.pull()).rejects.toThrow(
      `KB_CONFLUENCE_APPROVED_SELECTION=${selectionDigest(ALL)}`,
    )
    expect(calls.some((c) => c.url.includes('body.storage'))).toBe(false)
  })

  it('imports only the selected space and the selected single page', async () => {
    const { fn } = fakeFetch(corpusRoutes())
    const selection = parseSelection('DEV')!
    const reader = new ConfluenceSourceReader(
      { ...config, selection, approvedSelection: selectionDigest(selection) },
      fn,
    )
    const { changes } = await drain(reader)
    const ids = (changes as SourceDocument[]).map((d) => d.id)
    expect(ids.length).toBeGreaterThan(0)
    expect(ids.every((id) => id.startsWith('confluence:DEV/'))).toBe(true)
    const one = parseSelection('DEV:101')!
    const single = new ConfluenceSourceReader(
      { ...config, selection: one, approvedSelection: selectionDigest(one) },
      fn,
    )
    expect(((await drain(single)).changes as SourceDocument[]).map((d) => d.id)).toEqual([
      'confluence:DEV/101',
    ])
  })

  it('asks for a new approval when the selection changes', async () => {
    const { fn } = fakeFetch(corpusRoutes())
    const reader = new ConfluenceSourceReader(
      { ...config, selection: parseSelection('DEV')!, approvedSelection: selectionDigest(ALL) },
      fn,
    )
    await expect(reader.pull()).rejects.toThrow('not approved')
  })
})

describe('ConfluenceSourceReader', () => {
  it('lists pages and blogposts across spaces and maps them to SourceDocuments', async () => {
    const { fn, calls } = fakeFetch(corpusRoutes())
    const { mode, changes } = await drain(new ConfluenceSourceReader(config, fn))
    expect(mode).toBe('full')
    const docs = changes as SourceDocument[]
    // The whole corpus, not a prefix of it. Every listing this walks is a fan-out that a reader
    // could silently truncate: the spaces, the page/blogpost pair per space, and the results within
    // one listing. Because the pull is `full`, anything missing here is tombstoned by the ingestor.
    expect(docs.map((d) => d.id).sort()).toEqual([
      'confluence:DEV/101',
      'confluence:DEV/102',
      'confluence:DEV/202',
      'confluence:OPS/301',
      'confluence:OPS/302',
    ])
    const page = docById(docs, 'confluence:DEV/101')
    expect(page.source).toBe('confluence')
    expect(page.url).toBe('https://example.atlassian.net/wiki/spaces/DEV/pages/101/Onboarding')
    expect(page.title).toEqual({ de: 'Onboarding', en: 'Onboarding', zh: 'Onboarding' })
    expect(page.sourceLastModified).toBe('2026-07-20T10:00:00.000Z')
    expect(page.path).toEqual(['Dev Space', 'Handbook'])
    expect(page.markdown).toContain('Onboarding')
    expect(page.markdown).toContain('Welcome')
    // The second page of the SAME listing — a `results` loop that stops after the first entry lists
    // one page of a space that has many, and the full pull tombstones the rest.
    const standard = docById(docs, 'confluence:DEV/102')
    expect(standard.path).toEqual(['Dev Space'])
    expect(standard.markdown).toContain('no semicolons')
    expect(docs.some((d) => d.id === 'confluence:DEV/202')).toBe(true)
    // The second space must be read too — a reader that only listed spaces[0] loses a whole space's
    // corpus, and because the pull is `full` the ingestor tombstones every document in it.
    const runbook = docById(docs, 'confluence:OPS/301')
    expect(runbook.path).toEqual(['Ops Space'])
    expect(runbook.markdown).toContain('Restart the pod')
    // …and both content types of that second space: the loop body makes TWO listing calls per space,
    // and only the `page` one was observable while OPS had no blogpost.
    const review = docById(docs, 'confluence:OPS/302')
    expect(review.url).toBe('https://example.atlassian.net/wiki/spaces/OPS/blog/302')
    expect(review.markdown).toContain('Postmortem of the outage')
    // Auth header is a bearer token on every call (scoped Atlassian API tokens reject Basic auth).
    expect(calls[0].headers.Authorization).toBe(confluenceAuthHeader('tok-123'))
  })

  it('short-circuits to unchanged when versions are identical since the last commit', async () => {
    const { fn } = fakeFetch(corpusRoutes())
    const reader = new ConfluenceSourceReader(config, fn)
    await drain(reader) // first pull commits the fingerprint
    const second = await reader.pull()
    expect(second.mode).toBe('unchanged')
    const rest: SourceChange[] = []
    for await (const c of second.changes) rest.push(c)
    expect(rest).toHaveLength(0)
  })

  it('re-lists in full when a page version changes', async () => {
    const routes = corpusRoutes()
    const { fn } = fakeFetch(routes)
    const reader = new ConfluenceSourceReader(config, fn)
    await drain(reader)
    routes[`${WIKI}/content?spaceKey=DEV&type=page`] = {
      body: {
        results: [
          {
            id: '101',
            title: 'Onboarding',
            version: { number: 3 },
            _links: { webui: '/spaces/DEV/pages/101/Onboarding' },
          },
        ],
      },
    }
    const third = await reader.pull()
    expect(third.mode).toBe('full')
  })

  it('paginates spaces when a page is full', async () => {
    const spaces = Array.from({ length: 25 }, (_, i) => ({ key: `S${i}`, name: `Space ${i}` }))
    const routes: Record<string, Route> = {
      [`${WIKI}/space?limit=25&start=0`]: { body: { results: spaces } },
      [`${WIKI}/space?limit=25&start=25`]: { body: { results: [] } },
      [`${WIKI}/content`]: { body: { results: [] } },
    }
    const { fn, calls } = fakeFetch(routes)
    await drain(new ConfluenceSourceReader(config, fn))
    expect(calls.some((c) => c.url.includes('/space?limit=25&start=25'))).toBe(true)
  })

  it('rejects when a Confluence request returns a non-ok status', async () => {
    const routes: Record<string, Route> = {
      [`${WIKI}/space`]: { status: 401, body: {} },
    }
    const { fn } = fakeFetch(routes)
    const reader = new ConfluenceSourceReader(config, fn)
    await expect(reader.pull()).rejects.toThrow('Confluence KB source: 401')
  })

  it('sends the bearer auth header on every request, not just the first', async () => {
    const { fn, calls } = fakeFetch(corpusRoutes())
    await drain(new ConfluenceSourceReader(config, fn))
    expect(calls.length).toBeGreaterThan(1)
    expect(calls.every((c) => c.headers.Authorization === confluenceAuthHeader('tok-123'))).toBe(
      true,
    )
  })

  // The language is decided per page (developer ruling 4 of 2026-09-17 on finding 39). Before it,
  // every page this token could see was indexed as English by a reader that had never read one.
  //
  // The two bodies are real prose, not invented sentences, for the reason language.spec.ts gives:
  // invented prose only proves the detector reads invented prose. This deployment ingests no
  // Confluence space, so they are the same real pages that file uses (a German page of the helm
  // documentation and an English page of the REACH-B2C setup), marked up the way Confluence stores a
  // page rather than the way GitLab stores one.
  describe('the language of a page', () => {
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

    // One space with one page, which is all a language case needs.
    function onePage(html: string): Record<string, Route> {
      const listed = {
        id: '101',
        title: 'Page',
        version: { number: 1 },
        _links: { webui: '/spaces/DEV/pages/101/Page' },
      }
      return {
        [`${WIKI}/space`]: { body: { results: [{ key: 'DEV', name: 'Dev Space' }] } },
        [`${WIKI}/content?spaceKey=DEV&type=page`]: { body: { results: [listed] } },
        [`${WIKI}/content?spaceKey=DEV&type=blogpost`]: { body: { results: [] } },
        [`${WIKI}/content/101`]: {
          body: {
            title: 'Page',
            body: { storage: { value: html } },
            version: { when: '2026-07-20T10:00:00.000Z' },
            ancestors: [],
            _links: { webui: '/spaces/DEV/pages/101/Page' },
          },
        },
      }
    }

    const langOf = async (html: string, cfg: ConfluenceKbConfig = config): Promise<string> => {
      const { fn } = fakeFetch(onePage(html))
      const { changes } = await drain(new ConfluenceSourceReader(cfg, fn))
      return (changes[0] as SourceDocument).sourceLang
    }

    it('indexes each page in the language that page is written in', async () => {
      expect(await langOf(GERMAN_BODY)).toBe('de')
      // The English case is the anti-vacuity half: a reader that answered 'de' for everything would
      // pass the line above on its own.
      expect(await langOf(ENGLISH_BODY)).toBe('en')
    })

    it('lets KB_CONFLUENCE_LANG pin the source, whatever the pages look like', async () => {
      expect(await langOf(GERMAN_BODY, { ...config, lang: 'zh' })).toBe('zh')
    })

    it('keeps English for a page that carries no profilable prose', async () => {
      // A stub has no sentence to read, so nothing is known about it and it keeps the value it had
      // before detection existed rather than being assigned a language on no evidence.
      expect(await langOf('<h1>Onboarding</h1><p>TBD</p>')).toBe('en')
    })
  })
})
