import {
  GitLabWikiSourceReader,
  parseGitLabWikiKbConfig,
  type GitLabWikiKbConfig,
} from './gitlab-wiki-source-reader'
import { isTombstone, type SourceChange, type SourceDocument } from './kb-shape'
import { layerOf } from './write/layer'
import { pageOfWikiDocumentId } from './write/write-corpus'

const config: GitLabWikiKbConfig = {
  baseUrl: 'https://git.example',
  wikis: ['workbench-demo/general-wiki'],
  token: 'glpat-test',
}

const apiFor = (wiki: string) => `https://git.example/api/v4/projects/${encodeURIComponent(wiki)}`
const API = apiFor('workbench-demo/general-wiki')

interface Route {
  body: unknown
  headers?: Record<string, string>
  status?: number
}

// A fake `fetch` keyed by URL prefix (longest prefix wins); records every request so auth and
// pagination can be asserted. `routes` is captured by reference so a test can mutate it between
// pulls, which is how the fingerprint cases below change a wiki underneath a live reader.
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
      new Response(JSON.stringify(match.body), {
        status: match.status ?? 200,
        headers: match.headers,
      }),
    )
  }
  return { fn: fn as typeof fetch, calls }
}

interface ListedPage {
  slug?: string
  title?: string
  format?: string
  content?: string
}

const page = (slug: string, content: string, over: Partial<ListedPage> = {}): ListedPage => ({
  slug,
  title: slug,
  format: 'markdown',
  content,
  ...over,
})

// One wiki's list route: `/wikis?with_content=1` is the only call this reader makes.
const listRoute = (pages: ListedPage[], apiBase = API): Record<string, Route> => ({
  [`${apiBase}/wikis`]: { body: pages },
})

async function drain(reader: GitLabWikiSourceReader): Promise<{
  mode: string
  changes: SourceChange[]
  commit: () => void
}> {
  const pull = await reader.pull()
  const changes: SourceChange[] = []
  for await (const change of pull.changes) {
    changes.push(change)
  }
  return { mode: pull.mode, changes, commit: pull.commit }
}

const docs = (changes: SourceChange[]): SourceDocument[] =>
  changes.filter((c): c is SourceDocument => !isTombstone(c))

describe('parseGitLabWikiKbConfig', () => {
  const env = (over: Record<string, string | undefined>) => (key: string) =>
    ({
      KB_GITLAB_BASE_URL: 'https://git.example/',
      KB_GITLAB_TOKEN: 'glpat',
      KB_GITLAB_WIKIS: 'workbench-demo/general-wiki',
      ...over,
    })[key]

  it('reads the base URL and token the repository reader already uses', () => {
    expect(parseGitLabWikiKbConfig(env({}))).toEqual({
      baseUrl: 'https://git.example',
      wikis: ['workbench-demo/general-wiki'],
      token: 'glpat',
    })
  })

  it('splits and trims a comma-separated wiki list', () => {
    const parsed = parseGitLabWikiKbConfig(env({ KB_GITLAB_WIKIS: ' a/one , b/two ,,' }))
    expect(parsed?.wikis).toEqual(['a/one', 'b/two'])
  })

  // KB_GITLAB_WIKIS is what turns this reader on: a deployment that ingests repositories only must
  // not gain a wiki reader by having a base URL and a token.
  it.each(['KB_GITLAB_BASE_URL', 'KB_GITLAB_TOKEN', 'KB_GITLAB_WIKIS'])(
    'is not configured without %s',
    (missing) => {
      expect(parseGitLabWikiKbConfig(env({ [missing]: undefined }))).toBeNull()
    },
  )

  it('is not configured by a wiki list that names no wiki', () => {
    expect(parseGitLabWikiKbConfig(env({ KB_GITLAB_WIKIS: ' , ' }))).toBeNull()
  })
})

describe('GitLabWikiSourceReader', () => {
  it('lists a wiki in one call and streams its pages as documents', async () => {
    const { fn, calls } = fakeFetch(
      listRoute([page('memory', '# Global memory\n\nA rule.'), page('guidelines/prose', 'Text.')]),
    )
    const { mode, changes } = await drain(new GitLabWikiSourceReader(config, fn))

    expect(mode).toBe('full')
    expect(docs(changes).map((d) => d.id)).toEqual([
      'wiki:workbench-demo/general-wiki/memory.md',
      'wiki:workbench-demo/general-wiki/guidelines/prose.md',
    ])
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toContain('/wikis?with_content=1')
  })

  it('sends the token as a read-only private token header', async () => {
    const { fn, calls } = fakeFetch(listRoute([page('memory', 'A rule.')]))
    await drain(new GitLabWikiSourceReader(config, fn))
    expect(calls[0].headers).toEqual({ 'PRIVATE-TOKEN': 'glpat-test' })
  })

  it('builds the document a wiki page is', async () => {
    const { fn } = fakeFetch(
      listRoute([page('guidelines/prose', '# Prose rules\n\nWrite plainly.')]),
    )
    const [doc] = docs((await drain(new GitLabWikiSourceReader(config, fn))).changes)

    expect(doc).toMatchObject({
      id: 'wiki:workbench-demo/general-wiki/guidelines/prose.md',
      source: 'wiki',
      url: 'https://git.example/workbench-demo/general-wiki/-/wikis/guidelines/prose',
      sourceLang: 'en',
      markdown: '# Prose rules\n\nWrite plainly.',
      path: ['general-wiki', 'guidelines'],
    })
    expect(doc.title).toEqual({ de: 'Prose rules', en: 'Prose rules', zh: 'Prose rules' })
    expect(Number.isFinite(Date.parse(doc.sourceLastModified))).toBe(true)
  })

  it("titles a page by the wiki's own title when it opens with no heading", async () => {
    const { fn } = fakeFetch(listRoute([page('memory', 'No heading here.', { title: 'Memory' })]))
    const [doc] = docs((await drain(new GitLabWikiSourceReader(config, fn))).changes)
    expect(doc.title.en).toBe('Memory')
  })

  // The point of the file path over the slug: a page keyed by its slug classifies L5 and slips past
  // the human confirmation UC-KNOW-12 forces for L1, L2 and L3 (see `wiki-page-path.ts`).
  it('writes an id the write corpus reads back as a classified page', async () => {
    const { fn } = fakeFetch(listRoute([page('memory', 'A rule.')]))
    const [doc] = docs((await drain(new GitLabWikiSourceReader(config, fn))).changes)

    const path = pageOfWikiDocumentId('workbench-demo/general-wiki', doc.id)
    expect(path).toBe('memory.md')
    expect(layerOf('workbench-demo/general-wiki', path!)).toBe('L2')
  })

  it('skips a page this pipeline cannot chunk', async () => {
    const { fn } = fakeFetch(
      listRoute([
        page('memory', 'A rule.'),
        page('legacy', 'Old.', { format: 'rdoc' }),
        page('nameless', 'Text.', { slug: undefined }),
      ]),
    )
    const { changes } = await drain(new GitLabWikiSourceReader(config, fn))
    expect(docs(changes).map((d) => d.id)).toEqual(['wiki:workbench-demo/general-wiki/memory.md'])
  })

  it('lists every configured wiki in one pull', async () => {
    const other = apiFor('workbench-demo/sampleapp')
    const { fn } = fakeFetch({
      ...listRoute([page('memory', 'General.')]),
      ...listRoute([page('memory', 'Project.')], other),
    })
    const reader = new GitLabWikiSourceReader(
      { ...config, wikis: ['workbench-demo/general-wiki', 'workbench-demo/sampleapp'] },
      fn,
    )
    const { changes } = await drain(reader)
    expect(docs(changes).map((d) => d.id)).toEqual([
      'wiki:workbench-demo/general-wiki/memory.md',
      'wiki:workbench-demo/sampleapp/memory.md',
    ])
  })

  // A listing that silently stopped at the first page would drop the rest of the wiki from a `full`
  // stream, and the ingestor would then tombstone every page it did not see.
  it('follows the pagination header when the listing is paged', async () => {
    const { fn } = fakeFetch({
      [`${API}/wikis?with_content=1&per_page=100&page=1`]: {
        body: [page('memory', 'A rule.')],
        headers: { 'x-next-page': '2' },
      },
      [`${API}/wikis?with_content=1&per_page=100&page=2`]: {
        body: [page('guidelines/prose', 'Text.')],
      },
    })
    const { changes } = await drain(new GitLabWikiSourceReader(config, fn))
    expect(docs(changes)).toHaveLength(2)
  })

  it('fails the pull, yielding no change at all, when the listing hits the page cap', async () => {
    let listed = 0
    const fn = ((input: string | URL | Request): Promise<Response> => {
      const n = Number(/[?&]page=(\d+)/.exec(String(input))?.[1] ?? 1)
      listed++
      return Promise.resolve(
        new Response(JSON.stringify([page(`p${n}`, 'Text.')]), {
          headers: { 'x-next-page': String(n + 1) },
        }),
      )
    }) as typeof fetch
    const yielded: SourceChange[] = []
    const run = async (): Promise<void> => {
      const pull = await new GitLabWikiSourceReader(config, fn).pull()
      for await (const change of pull.changes) yielded.push(change)
    }
    await expect(run()).rejects.toThrow(/200-page listing cap.*nothing was tombstoned/)
    expect(yielded).toEqual([])
    expect(listed).toBe(200)
  })

  it('raises a named error for a listing GitLab refused', async () => {
    const { fn } = fakeFetch({ [`${API}/wikis`]: { body: {}, status: 403 } })
    await expect(new GitLabWikiSourceReader(config, fn).pull()).rejects.toThrow(
      'GitLab wiki KB source: 403',
    )
  })
})

describe('GitLabWikiSourceReader fingerprint', () => {
  it('short-circuits to unchanged once a pull was committed', async () => {
    const { fn } = fakeFetch(listRoute([page('memory', 'A rule.')]))
    const reader = new GitLabWikiSourceReader(config, fn)

    const first = await drain(reader)
    expect(first.mode).toBe('full')
    first.commit()

    const second = await drain(reader)
    expect(second.mode).toBe('unchanged')
    expect(second.changes).toEqual([])
  })

  // The fingerprint is over the CONTENT because the wiki API exposes no version and no timestamp,
  // so an edit that leaves the page list identical still has to be seen.
  it('re-lists in full when a page was edited', async () => {
    const routes = listRoute([page('memory', 'A rule.')])
    const { fn } = fakeFetch(routes)
    const reader = new GitLabWikiSourceReader(config, fn)
    ;(await drain(reader)).commit()

    routes[`${API}/wikis`] = { body: [page('memory', 'A different rule.')] }
    const second = await drain(reader)
    expect(second.mode).toBe('full')
    expect(docs(second.changes)[0].markdown).toBe('A different rule.')
  })

  it.each([
    ['added', [page('memory', 'A rule.'), page('guidelines/prose', 'Text.')]],
    ['removed', []],
  ])('re-lists in full when a page was %s', async (_case, pages) => {
    const routes = listRoute([page('memory', 'A rule.')])
    const { fn } = fakeFetch(routes)
    const reader = new GitLabWikiSourceReader(config, fn)
    ;(await drain(reader)).commit()

    routes[`${API}/wikis`] = { body: pages }
    expect((await drain(reader)).mode).toBe('full')
  })

  // The ingestor calls commit() only after the whole pull applied, so a round that failed halfway
  // has to be rescanned rather than declared unchanged.
  it('does not advance the fingerprint of a pull that was never committed', async () => {
    const { fn } = fakeFetch(listRoute([page('memory', 'A rule.')]))
    const reader = new GitLabWikiSourceReader(config, fn)

    await drain(reader)
    expect((await drain(reader)).mode).toBe('full')
  })
})
