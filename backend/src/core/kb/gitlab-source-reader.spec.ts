import { Logger } from '@nestjs/common'
import {
  GitLabSourceReader,
  parseGitLabKbConfig,
  parseRefreshMinutes,
  type GitLabKbConfig,
} from './gitlab-source-reader'
import { type SourceChange } from './kb-shape'

// Drain a reader's pull into an array (the ingestor normally consumes the stream).
async function drain(reader: GitLabSourceReader): Promise<SourceChange[]> {
  const pull = await reader.pull()
  const changes: SourceChange[] = []
  for await (const change of pull.changes) {
    changes.push(change)
  }
  return changes
}

const config: GitLabKbConfig = {
  baseUrl: 'https://git.example',
  projects: ['workbench-demo/ai-first-development'],
  token: 'glpat-test',
  branch: 'main',
  concurrency: 3,
  // The declaration every deployment has today: nothing declared, so nothing is filtered out beyond
  // the extension. Every case below except the two path-filter ones runs on it, which is also the
  // assertion that adding the filter changed no existing behaviour.
  declaration: { ingested: [], excluded: [] },
}

const apiFor = (project: string) =>
  `https://git.example/api/v4/projects/${encodeURIComponent(project)}`
const API = apiFor('workbench-demo/ai-first-development')
const headUrl = (apiBase: string) => `${apiBase}/repository/commits?ref_name=main&per_page=1`
const HEAD = headUrl(API)

interface Route {
  body: unknown
  headers?: Record<string, string>
  status?: number
  raw?: boolean
}

// A fake `fetch` keyed by URL prefix (longest prefix wins); records every request so auth and
// pagination can be asserted. `routes` is captured by reference so a test can mutate it between pulls.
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
    const body = match.raw ? String(match.body) : JSON.stringify(match.body)
    return Promise.resolve(
      new Response(body, { status: match.status ?? 200, headers: match.headers }),
    )
  }
  return { fn: fn as typeof fetch, calls }
}

const treeEntry = (path: string, type: 'blob' | 'tree' = 'blob') => ({ path, type })

// Two pages of the corpus this reader actually serves, shortened; `language.spec.ts` carries the
// detector's own cases and the measurement over all 273 of them.
const GERMAN_PAGE = `# Rancher-Katalog-Struktur

Wie das HELM-Repo als Rancher-Chart-Katalog aufgebaut ist und wie das Install-Formular genutzt
wird. Maßgeblich ist die Rancher-Doku, und das Repo folgt ihr exakt. Der Verzeichnisname ist
zugleich der Chart-Name in der Rancher-UI, weil Rancher den Katalog so liest.
`

const ENGLISH_PAGE = `# Keycloak tier-credential setup

How to provision the Keycloak realm and client that the tier credential needs in an environment
that has not run this stack before. A dedicated realm keeps the trust domain of the tier separate
from the Keycloak that the other systems operate, which is what the decided requirement asks for.
`

// Routes for a project's corpus: head commit, the tree (plus a non-md blob and a directory that must
// be ignored), one raw body and one last-commit lookup per markdown file. `apiBase` lets a test wire
// several projects at once.
function routesFor(
  files: Record<string, string>,
  headSha = 'sha-1',
  apiBase = API,
): Record<string, Route> {
  const routes: Record<string, Route> = {
    [headUrl(apiBase)]: { body: [{ id: headSha, committed_date: '2026-06-01T08:00:00Z' }] },
    [`${apiBase}/repository/tree`]: {
      body: [
        ...Object.keys(files).map((p) => treeEntry(p)),
        treeEntry('img.png'),
        treeEntry('docs', 'tree'),
      ],
    },
  }
  for (const [path, markdown] of Object.entries(files)) {
    routes[`${apiBase}/repository/files/${encodeURIComponent(path)}/raw`] = {
      body: markdown,
      raw: true,
    }
    routes[`${apiBase}/repository/commits?path=${encodeURIComponent(path)}`] = {
      body: [{ committed_date: '2026-06-01T08:00:00Z' }],
    }
  }
  return routes
}

describe('parseGitLabKbConfig', () => {
  const env = (over: Record<string, string | undefined>) => (key: string) =>
    ({
      KB_GITLAB_BASE_URL: 'https://git.example/',
      KB_GITLAB_PROJECT: 'workbench-demo/ai-first-development',
      KB_GITLAB_TOKEN: 'glpat-test',
      ...over,
    })[key]

  it('parses a full config, strips the trailing slash, defaults branch + concurrency', () => {
    expect(parseGitLabKbConfig(env({}))).toEqual({ ...config, projectDeclarations: {} })
  })

  it('parses KB_GITLAB_PROJECTS into multiple projects (trimmed, blanks dropped)', () => {
    const parsed = parseGitLabKbConfig(
      env({
        KB_GITLAB_PROJECT: undefined,
        KB_GITLAB_PROJECTS: 'workbench-demo/a , workbench-demo/b ,, workbench-demo/c',
      }),
    )
    expect(parsed?.projects).toEqual(['workbench-demo/a', 'workbench-demo/b', 'workbench-demo/c'])
  })

  it('prefers KB_GITLAB_PROJECTS over the singular KB_GITLAB_PROJECT', () => {
    const parsed = parseGitLabKbConfig(
      env({ KB_GITLAB_PROJECTS: 'workbench-demo/x,workbench-demo/y' }),
    )
    expect(parsed?.projects).toEqual(['workbench-demo/x', 'workbench-demo/y'])
  })

  it('parses the declared ingested and excluded paths (WP-39.5 section 12)', () => {
    const parsed = parseGitLabKbConfig(
      env({
        KB_GITLAB_INGEST_PATHS: 'docs/design/**, docs/README.md',
        KB_GITLAB_EXCLUDE_PATHS: 'docs/plans/**',
      }),
    )
    expect(parsed?.declaration).toEqual({
      ingested: ['docs/design/**', 'docs/README.md'],
      excluded: ['docs/plans/**'],
    })
  })

  it('reads KB_GITLAB_LANG, and leaves the language to the pages when it is unset', () => {
    expect(parseGitLabKbConfig(env({ KB_GITLAB_LANG: 'de' }))?.lang).toBe('de')
    expect(parseGitLabKbConfig(env({}))?.lang).toBeUndefined()
    expect(() => parseGitLabKbConfig(env({ KB_GITLAB_LANG: 'deutsch' }))).toThrow('KB_GITLAB_LANG')
  })

  it('honors an explicit branch and concurrency', () => {
    const parsed = parseGitLabKbConfig(
      env({ KB_GITLAB_BRANCH: 'develop', KB_REFRESH_CONCURRENCY: '5' }),
    )
    expect(parsed).toMatchObject({ branch: 'develop', concurrency: 5 })
  })

  it('refuses a concurrency of 0 rather than yielding an empty full pull', () => {
    // streamFull's prefetch guard is `window.length < this.config.concurrency`, so a concurrency
    // of 0 never starts a fetch: the generator yields no documents while pull() still reports
    // mode: 'full', and the ingestor's tombstone sweep reads that valid-looking empty full pull as
    // license to drop every live document of the source. A misconfigured KB_REFRESH_CONCURRENCY=0
    // would silently delete the corpus, so this is refused at config-parse time instead.
    expect(() => parseGitLabKbConfig(env({ KB_REFRESH_CONCURRENCY: '0' }))).toThrow(/concurrency/i)
  })

  it.each(['KB_GITLAB_BASE_URL', 'KB_GITLAB_PROJECT', 'KB_GITLAB_TOKEN'])(
    'returns null (mock fallback) when %s is missing',
    (key) => {
      expect(parseGitLabKbConfig(env({ [key]: undefined }))).toBeNull()
    },
  )
})

// One reader, several projects, and the projects do not share a branch or a tree shape: the local
// deployment reads ai-workbench on `develop` and paradise-knowledge on `master`, and pk's content
// roots (`projects/`, `topics/`) would drop almost all of ai-workbench if they were the shared
// declaration. Each project may therefore carry its own branch (`path@branch` in the list), its own
// declaration (`project=path` entries in KB_GITLAB_INGEST_PATHS / KB_GITLAB_EXCLUDE_PATHS) and its
// own language (`KB_GITLAB_PROJECT_SETTINGS`).
describe('parseGitLabKbConfig: per-project settings', () => {
  const PK = 'bitbucket/PARUT/paradise-knowledge'
  const env = (over: Record<string, string | undefined>) => (key: string) =>
    ({
      KB_GITLAB_BASE_URL: 'https://git.example',
      KB_GITLAB_TOKEN: 'glpat-test',
      KB_GITLAB_BRANCH: 'develop',
      ...over,
    })[key]

  it('reads a branch after @ for that project, and the shared branch for the others', () => {
    const parsed = parseGitLabKbConfig(
      env({ KB_GITLAB_PROJECTS: `workbench-demo/ai-workbench, ${PK}@master` }),
    )
    expect(parsed?.projects).toEqual(['workbench-demo/ai-workbench', PK])
    expect(parsed?.branch).toBe('develop')
    expect(parsed?.projectSettings).toEqual({ [PK]: { branch: 'master' } })
  })

  it('keeps a branch name with slashes whole', () => {
    const parsed = parseGitLabKbConfig(env({ KB_GITLAB_PROJECTS: 'workbench-demo/a@feature/kb-x' }))
    expect(parsed?.projectSettings).toEqual({ 'workbench-demo/a': { branch: 'feature/kb-x' } })
  })

  it('carries no per-project settings when none are configured', () => {
    expect(
      parseGitLabKbConfig(env({ KB_GITLAB_PROJECTS: 'workbench-demo/a,workbench-demo/b' }))
        ?.projectSettings,
    ).toBeUndefined()
  })

  it('refuses an @ with no branch after it', () => {
    expect(() => parseGitLabKbConfig(env({ KB_GITLAB_PROJECTS: 'workbench-demo/a@' }))).toThrow(
      /KB_GITLAB_PROJECTS.*workbench-demo\/a@/,
    )
  })

  it('refuses a project listed twice, whose documents would collide on one id', () => {
    expect(() =>
      parseGitLabKbConfig(
        env({ KB_GITLAB_PROJECTS: 'workbench-demo/a@main, workbench-demo/a@develop' }),
      ),
    ).toThrow(/workbench-demo\/a.*twice/)
  })

  it('reads a per-project branch and language, and the declaration from project=path entries', () => {
    const parsed = parseGitLabKbConfig(
      env({
        KB_GITLAB_PROJECTS: `workbench-demo/ai-workbench,${PK}@master`,
        KB_GITLAB_INGEST_PATHS: `${PK}=projects/,${PK}=topics/`,
        KB_GITLAB_EXCLUDE_PATHS: `${PK}=**/plugin/**`,
        KB_GITLAB_PROJECT_SETTINGS: JSON.stringify({ [PK]: { lang: 'de' } }),
      }),
    )
    expect(parsed?.projectSettings).toEqual({ [PK]: { branch: 'master', lang: 'de' } })
    expect(parsed?.projectDeclarations).toEqual({
      [PK]: { ingested: ['projects/', 'topics/'], excluded: ['**/plugin/**'] },
    })
    // The shared declaration is untouched: ai-workbench still ingests everything.
    expect(parsed?.declaration).toEqual({ ingested: [], excluded: [] })
  })

  // The shape this variable had before the declaration moved to `project=path` entries: dropped
  // silently, it would ingest what the operator meant to keep out, so it is refused with the place
  // the declaration lives now.
  it('refuses a path list in KB_GITLAB_PROJECT_SETTINGS and names where it belongs', () => {
    expect(() =>
      parseGitLabKbConfig(
        env({
          KB_GITLAB_PROJECTS: 'workbench-demo/a',
          KB_GITLAB_PROJECT_SETTINGS: '{"workbench-demo/a":{"excludePaths":["docs/plans/**"]}}',
        }),
      ),
    ).toThrow(
      /workbench-demo\/a.*excludePaths.*"workbench-demo\/a=<path>".*KB_GITLAB_EXCLUDE_PATHS/,
    )
  })

  it('leaves the declaration shared when the entry names only a language', () => {
    const parsed = parseGitLabKbConfig(
      env({
        KB_GITLAB_PROJECTS: 'workbench-demo/a',
        KB_GITLAB_PROJECT_SETTINGS: '{"workbench-demo/a":{"lang":"zh"}}',
      }),
    )
    expect(parsed?.projectSettings).toEqual({ 'workbench-demo/a': { lang: 'zh' } })
  })

  it.each([
    ['not JSON', '{nope', /KB_GITLAB_PROJECT_SETTINGS/],
    ['an array', '[]', /KB_GITLAB_PROJECT_SETTINGS.*object/],
    [
      'a project that is not listed',
      '{"workbench-demo/zz":{"lang":"de"}}',
      /workbench-demo\/zz.*KB_GITLAB_PROJECTS/,
    ],
    ['an unknown field', '{"workbench-demo/a":{"exclude":["x/"]}}', /workbench-demo\/a.*exclude/],
    [
      'a path list, which moved to project=path entries',
      '{"workbench-demo/a":{"ingestPaths":["d/"]}}',
      /ingestPaths/,
    ],
    ['an entry that is not an object', '{"workbench-demo/a":"docs/"}', /workbench-demo\/a/],
    ['an unknown language', '{"workbench-demo/a":{"lang":"deutsch"}}', /lang/],
    // `String(value)` used to accept the first and silently ignore the second.
    ['a language in an array', '{"workbench-demo/a":{"lang":["de"]}}', /workbench-demo\/a.*lang/],
    ['an empty language', '{"workbench-demo/a":{"lang":""}}', /workbench-demo\/a.*lang/],
    [
      'a language that is not a string',
      '{"workbench-demo/a":{"lang":7}}',
      /workbench-demo\/a.*lang/,
    ],
  ])('refuses %s at boot rather than ingesting the wrong set', (_label, raw, message) => {
    expect(() =>
      parseGitLabKbConfig(
        env({ KB_GITLAB_PROJECTS: 'workbench-demo/a', KB_GITLAB_PROJECT_SETTINGS: raw }),
      ),
    ).toThrow(message)
  })

  it('treats a blank KB_GITLAB_PROJECT_SETTINGS as unset', () => {
    expect(
      parseGitLabKbConfig(
        env({ KB_GITLAB_PROJECTS: 'workbench-demo/a', KB_GITLAB_PROJECT_SETTINGS: '  ' }),
      )?.projectSettings,
    ).toBeUndefined()
  })
})

describe('parseRefreshMinutes', () => {
  it('defaults to 60, accepts 0 as disabled and rejects garbage', () => {
    expect(parseRefreshMinutes(undefined)).toBe(60)
    expect(parseRefreshMinutes('nope')).toBe(60)
    expect(parseRefreshMinutes('0')).toBe(0)
    expect(parseRefreshMinutes('30')).toBe(30)
  })
})

describe('GitLabSourceReader', () => {
  it('first pull is a full stream: project-qualified id, url, repo-folder path, title from H1', async () => {
    const { fn } = fakeFetch(
      routesFor({ 'specification/testing.md': '# Testing Standard\n\nBody.' }),
    )
    const pull = await new GitLabSourceReader(config, fn).pull()
    expect(pull.mode).toBe('full')
    const docs: SourceChange[] = []
    for await (const c of pull.changes) {
      docs.push(c)
    }

    expect(docs).toHaveLength(1)
    expect(docs[0]).toMatchObject({
      id: 'gitlab:workbench-demo/ai-first-development/specification/testing',
      source: 'gitlab',
      url: 'https://git.example/workbench-demo/ai-first-development/-/blob/main/specification/testing.md',
      sourceLang: 'en',
      sourceLastModified: '2026-06-01T08:00:00Z',
      markdown: '# Testing Standard\n\nBody.',
      title: { de: 'Testing Standard', en: 'Testing Standard', zh: 'Testing Standard' },
      // The repo short name is the top browse folder, then the file's directories.
      path: ['ai-first-development', 'specification'],
    })
  })

  it('falls back to the filename when the document has no H1', async () => {
    const { fn } = fakeFetch(routesFor({ 'notes/scratch-pad.md': 'no heading here' }))
    const [doc] = await drain(new GitLabSourceReader(config, fn))
    expect((doc as { title: { en: string } }).title.en).toBe('scratch-pad')
  })

  // The language is decided per document (developer ruling 4 of 2026-09-17 on finding 39). Before
  // it, every document of this reader was indexed as English, and the corpus of the deployment this
  // was measured on is 252 German pages out of 273.
  it('indexes each document in the language that document is written in', async () => {
    const { fn } = fakeFetch(
      routesFor({
        'projects/helm/rancher-catalog.md': GERMAN_PAGE,
        'topics/reach-b2c/keycloak-tier-setup.md': ENGLISH_PAGE,
      }),
    )
    const docs = await drain(new GitLabSourceReader(config, fn))
    expect(docs.map((d) => [d.id, (d as { sourceLang: string }).sourceLang])).toEqual([
      ['gitlab:workbench-demo/ai-first-development/projects/helm/rancher-catalog', 'de'],
      ['gitlab:workbench-demo/ai-first-development/topics/reach-b2c/keycloak-tier-setup', 'en'],
    ])
  })

  it('lets KB_GITLAB_LANG pin the source, whatever the pages look like', async () => {
    const { fn } = fakeFetch(routesFor({ 'projects/helm/rancher-catalog.md': GERMAN_PAGE }))
    const [doc] = await drain(new GitLabSourceReader({ ...config, lang: 'zh' }, fn))
    expect((doc as { sourceLang: string }).sourceLang).toBe('zh')
  })

  it('keeps English for a page that carries no profilable prose', async () => {
    // A stub has no sentence to read, so nothing is known about it and it keeps the value it had
    // before detection existed rather than being assigned a language on no evidence.
    const { fn } = fakeFetch(routesFor({ 'notes/scratch-pad.md': '# Helm\n\nTBD.' }))
    const [doc] = await drain(new GitLabSourceReader(config, fn))
    expect((doc as { sourceLang: string }).sourceLang).toBe('en')
  })

  it('sends the token on every request and only pulls .md blobs', async () => {
    const { fn, calls } = fakeFetch(routesFor({ 'README.md': '# Readme' }))
    const docs = await drain(new GitLabSourceReader(config, fn))

    expect(docs.map((d) => d.id)).toEqual(['gitlab:workbench-demo/ai-first-development/README'])
    expect(calls.length).toBeGreaterThan(1)
    for (const call of calls) {
      expect(call.headers['PRIVATE-TOKEN']).toBe('glpat-test')
    }
  })

  it('ingests only the declared paths, and never fetches an excluded file at all', async () => {
    const { fn, calls } = fakeFetch(
      routesFor({
        'docs/design/a.md': '# Design A',
        'docs/IMPLEMENTATION-STATUS.md': '# Status ledger',
      }),
    )
    const cfg: GitLabKbConfig = {
      ...config,
      declaration: { ingested: ['docs/design/**'], excluded: ['docs/IMPLEMENTATION-STATUS.md'] },
    }
    const docs = await drain(new GitLabSourceReader(cfg, fn))

    expect(docs.map((d) => d.id)).toEqual([
      'gitlab:workbench-demo/ai-first-development/docs/design/a',
    ])
    // The filter sits on the tree listing, not on the result, so an excluded page costs no API call
    // at all: neither its raw body nor its last-commit lookup is requested. Routes for both exist,
    // so a filter that only dropped the finished document would show up here.
    expect(calls.filter((c) => c.url.includes('IMPLEMENTATION-STATUS'))).toEqual([])
  })

  it('excludes a path that an ingest glob also names (excluded wins in the wired reader too)', async () => {
    const { fn } = fakeFetch(
      routesFor({ 'docs/design/a.md': '# Design A', 'docs/plans/old.md': '# Stale plan' }),
    )
    const cfg: GitLabKbConfig = {
      ...config,
      declaration: { ingested: ['docs/**'], excluded: ['docs/plans/**'] },
    }
    const docs = await drain(new GitLabSourceReader(cfg, fn))
    expect(docs.map((d) => d.id)).toEqual([
      'gitlab:workbench-demo/ai-first-development/docs/design/a',
    ])
  })

  it('applies each project its own boundary, and the shared one only to projects without', async () => {
    // repo-a declares docs/design only; repo-b declares nothing and keeps the shared exclusion.
    const routes = {
      ...routesFor(
        { 'docs/design/a.md': '# A', 'docs/plans/p.md': '# Plan A' },
        'sha-a',
        apiFor('workbench-demo/repo-a'),
      ),
      ...routesFor(
        { 'docs/design/b.md': '# B', 'docs/plans/q.md': '# Plan B' },
        'sha-b',
        apiFor('workbench-demo/repo-b'),
      ),
    }
    const cfg: GitLabKbConfig = {
      ...config,
      projects: ['workbench-demo/repo-a', 'workbench-demo/repo-b'],
      declaration: { ingested: [], excluded: ['docs/design/**'] },
      projectDeclarations: {
        'workbench-demo/repo-a': { ingested: ['docs/design/**'], excluded: [] },
      },
    }
    const docs = await drain(new GitLabSourceReader(cfg, fakeFetch(routes).fn))
    expect(docs.map((d) => d.id).sort()).toEqual([
      'gitlab:workbench-demo/repo-a/docs/design/a',
      'gitlab:workbench-demo/repo-b/docs/plans/q',
    ])
  })

  it('ingests several projects into one source, each under its own repo folder (no id collision)', async () => {
    // Both repos have a README.md — the project-qualified id keeps them distinct.
    const routes = {
      ...routesFor({ 'README.md': '# Repo A' }, 'sha-a', apiFor('workbench-demo/repo-a')),
      ...routesFor({ 'README.md': '# Repo B' }, 'sha-b', apiFor('workbench-demo/repo-b')),
    }
    const cfg: GitLabKbConfig = {
      ...config,
      projects: ['workbench-demo/repo-a', 'workbench-demo/repo-b'],
    }
    const docs = await drain(new GitLabSourceReader(cfg, fakeFetch(routes).fn))

    expect(docs.map((d) => d.id).sort()).toEqual([
      'gitlab:workbench-demo/repo-a/README',
      'gitlab:workbench-demo/repo-b/README',
    ])
    const byId = Object.fromEntries(docs.map((d) => [d.id, d as { path?: string[] }]))
    expect(byId['gitlab:workbench-demo/repo-a/README'].path).toEqual(['repo-a'])
    expect(byId['gitlab:workbench-demo/repo-b/README'].path).toEqual(['repo-b'])
  })

  // The pull-lifecycle tests above all run on a one-project config, where "probe every project" and
  // "probe projects[0]" build the same head map. A second project only becomes observable across a
  // commit()ed pull: with its head missing from the map, a commit in it never flips `unchanged`, so
  // its documents freeze at their first-ingest content forever while `asOf` keeps advancing.
  it('re-lists when the SECOND project moves (every project is probed, not just the first)', async () => {
    const routes = {
      ...routesFor({ 'README.md': '# Repo A' }, 'sha-a', apiFor('workbench-demo/repo-a')),
      ...routesFor({ 'README.md': '# Repo B' }, 'sha-b', apiFor('workbench-demo/repo-b')),
    }
    const cfg: GitLabKbConfig = {
      ...config,
      projects: ['workbench-demo/repo-a', 'workbench-demo/repo-b'],
    }
    const { fn, calls } = fakeFetch(routes)
    const reader = new GitLabSourceReader(cfg, fn)
    const first = await reader.pull()
    await drainPull(first)
    first.commit()

    // One head probe per project, both projects, every pull.
    const before = calls.length
    const second = await reader.pull()
    expect(second.mode).toBe('unchanged')
    expect(calls.slice(before).map((c) => c.url)).toEqual([
      headUrl(apiFor('workbench-demo/repo-a')),
      headUrl(apiFor('workbench-demo/repo-b')),
    ])

    // Only repo-b moves. repo-a's head is deliberately untouched, so a reader that stopped after the
    // first project sees no change at all and answers `unchanged`.
    routes[headUrl(apiFor('workbench-demo/repo-b'))] = { body: [{ id: 'sha-b2' }] }
    routes[`${apiFor('workbench-demo/repo-b')}/repository/files/README.md/raw`] = {
      body: '# Repo B v2',
      raw: true,
    }
    const third = await reader.pull()
    expect(third.mode).toBe('full')
    const ids = (await drainPull(third)).map((c) => c.id).sort()
    expect(ids).toEqual([
      'gitlab:workbench-demo/repo-a/README',
      'gitlab:workbench-demo/repo-b/README',
    ])
  })

  it('follows x-next-page pagination of the repository tree', async () => {
    const routes: Record<string, Route> = {
      [HEAD]: { body: [{ id: 'sha-1' }] },
      [`${API}/repository/tree?recursive=true&ref=main&per_page=100&page=1`]: {
        body: [treeEntry('a.md')],
        headers: { 'x-next-page': '2' },
      },
      [`${API}/repository/tree?recursive=true&ref=main&per_page=100&page=2`]: {
        body: [treeEntry('b.md')],
      },
    }
    for (const path of ['a.md', 'b.md']) {
      routes[`${API}/repository/files/${encodeURIComponent(path)}/raw`] = {
        body: `# ${path}`,
        raw: true,
      }
      routes[`${API}/repository/commits?path=${encodeURIComponent(path)}`] = {
        body: [{ committed_date: '2026-06-01T08:00:00Z' }],
      }
    }

    const docs = await drain(new GitLabSourceReader(config, fakeFetch(routes).fn))
    expect(docs.map((d) => d.id).sort()).toEqual([
      'gitlab:workbench-demo/ai-first-development/a',
      'gitlab:workbench-demo/ai-first-development/b',
    ])
  })

  it('fails the pull, yielding no change at all, when the tree walk hits the page cap', async () => {
    // A tree that announces a next page forever: a partial listing must never reach the tombstone
    // derivation, so the pull throws before a single change is produced.
    let treePages = 0
    const fn = ((input: string | URL | Request): Promise<Response> => {
      const url = String(input)
      if (url.startsWith(HEAD))
        return Promise.resolve(new Response(JSON.stringify([{ id: 'sha' }])))
      const page = Number(/[?&]page=(\d+)/.exec(url)?.[1] ?? 1)
      treePages++
      return Promise.resolve(
        new Response(JSON.stringify([treeEntry(`d${page}.md`)]), {
          headers: { 'x-next-page': String(page + 1) },
        }),
      )
    }) as typeof fetch
    const yielded: SourceChange[] = []
    const run = async (): Promise<void> => {
      const pull = await new GitLabSourceReader(config, fn).pull()
      for await (const change of pull.changes) yielded.push(change)
    }
    await expect(run()).rejects.toThrow(/200-page listing cap.*nothing was tombstoned/)
    expect(yielded).toEqual([])
    expect(treePages).toBe(200)
  })

  it('short-circuits to unchanged when every head SHA matches (one probe per project)', async () => {
    const { fn, calls } = fakeFetch(routesFor({ 'a.md': '# A' }))
    const reader = new GitLabSourceReader(config, fn)
    const first = await reader.pull()
    for await (const _ of first.changes) {
      void _
    }
    first.commit()

    const before = calls.length
    const second = await reader.pull()
    expect(second.mode).toBe('unchanged')
    expect(calls.length - before).toBe(1) // exactly the head probe (single project)
    expect(await drainPull(second)).toHaveLength(0)
  })

  it('does not advance the fingerprint without commit() (failed apply -> rescan next round)', async () => {
    const { fn } = fakeFetch(routesFor({ 'a.md': '# A' }))
    const reader = new GitLabSourceReader(config, fn)
    const first = await reader.pull()
    for await (const _ of first.changes) {
      void _
    }
    // no commit() — e.g. the ingest threw
    const second = await reader.pull()
    expect(second.mode).toBe('full')
  })

  it('re-lists in full when a head SHA changed (deletions are the ingestor’s full-pull derivation)', async () => {
    const routes = routesFor({ 'a.md': '# A v1', 'gone.md': '# Gone' })
    const { fn } = fakeFetch(routes)
    const reader = new GitLabSourceReader(config, fn)
    const first = await reader.pull()
    for await (const _ of first.changes) {
      void _
    }
    first.commit()

    // New head + the listing no longer contains gone.md.
    routes[HEAD] = { body: [{ id: 'sha-2' }] }
    routes[`${API}/repository/tree`] = {
      body: [treeEntry('a.md'), treeEntry('img.png'), treeEntry('docs', 'tree')],
    }
    const second = await reader.pull()
    expect(second.mode).toBe('full')
    const ids = (await drainPull(second)).map((c) => c.id)
    expect(ids).toEqual(['gitlab:workbench-demo/ai-first-development/a'])
  })

  it('full pull streams with bounded prefetch (never more than `concurrency` raw fetches in flight)', async () => {
    const files = Object.fromEntries(
      Array.from({ length: 8 }, (_, i) => [`f${i}.md`, `# F${i}`]),
    ) as Record<string, string>
    const routes = routesFor(files)
    let inflight = 0
    let maxInflight = 0
    const base = fakeFetch(routes).fn
    const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/raw?')) {
        inflight++
        maxInflight = Math.max(maxInflight, inflight)
        await new Promise<void>((resolve) => setTimeout(resolve, 5))
        inflight--
      }
      return base(input, init)
    }) as typeof fetch

    const docs = await drain(new GitLabSourceReader(config, fn))
    expect(docs).toHaveLength(8)
    expect(maxInflight).toBeLessThanOrEqual(3)
  })

  it('rejects when GitLab answers non-2xx', async () => {
    const routes = routesFor({ 'a.md': '# A' })
    routes[`${API}/repository/tree`] = { body: { message: 'unauthorized' }, status: 401 }
    const { fn } = fakeFetch(routes)
    await expect(drain(new GitLabSourceReader(config, fn))).rejects.toThrow('401')
  })

  it('does not leak an unhandled rejection when concurrent document fetches fail', async () => {
    // The tree lists >= `concurrency` files but no raw/commit routes exist, so every document() 404s.
    // The first awaited one throws and exits the stream, abandoning the other in-flight prefetches —
    // those must stay handled, not surface as a process-killing unhandledRejection (GitLab-outage bug).
    const routes: Record<string, Route> = {
      [HEAD]: { body: [{ id: 'sha-1' }] },
      [`${API}/repository/tree`]: {
        body: [treeEntry('a.md'), treeEntry('b.md'), treeEntry('c.md')],
      },
    }
    const { fn } = fakeFetch(routes)

    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      await expect(drain(new GitLabSourceReader(config, fn))).rejects.toThrow(/GitLab KB source/)
      await new Promise((resolve) => setTimeout(resolve, 20))
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
    expect(unhandled).toEqual([])
  })
})

async function drainPull(pull: { changes: AsyncIterable<SourceChange> }): Promise<SourceChange[]> {
  const changes: SourceChange[] = []
  for await (const change of pull.changes) {
    changes.push(change)
  }
  return changes
}

describe('GitLabSourceReader with one path declaration across several projects', () => {
  // D10 gives a reader ONE declaration while a reader ingests SEVERAL projects
  // (KB_GITLAB_PROJECTS). Filled from one project's `docs/README.md` section 12, that one table then
  // governs every other project too, and each of their documents it does not name is dropped from
  // the listing and afterwards tombstoned by the ingestor's derived sweep. The full-pull wipe guard
  // stays quiet about it: it refuses only a listing that renews NO live document of a source, and
  // this listing still renews the one project the table fits, so the sweep looks like an ordinary
  // refresh. Refusing at boot is the wrong answer (repositories that really do share a tree shape
  // are a legitimate deployment), so the reader has to say it out loud instead.
  const twoProjects = ['workbench-demo/repo-a', 'workbench-demo/repo-b']
  const twoProjectRoutes = () => ({
    ...routesFor({ 'docs/design/a.md': '# Design A' }, 'sha-a', apiFor('workbench-demo/repo-a')),
    ...routesFor({ 'docs/design/b.md': '# Design B' }, 'sha-b', apiFor('workbench-demo/repo-b')),
  })

  it('warns once, naming every project the single declaration now governs', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const cfg: GitLabKbConfig = {
      ...config,
      projects: twoProjects,
      declaration: { ingested: ['docs/design/**'], excluded: [] },
    }
    const reader = new GitLabSourceReader(cfg, fakeFetch(twoProjectRoutes()).fn)

    expect(warn).toHaveBeenCalledTimes(1)
    const message = String(warn.mock.calls[0][0])
    // Naming the repositories is the whole point. A warning that says "several projects" tells the
    // operator that something is governed without saying what, so there is nothing they can check.
    for (const project of twoProjects) {
      expect(message).toContain(project)
    }
    // It also has to say what the silence costs, or it reads as a note instead of a data-loss risk.
    expect(message).toContain('KB_GITLAB_INGEST_PATHS')
    expect(message).toMatch(/tombstone/i)
    expect(message).toMatch(/wipe guard/i)

    // The deployment still boots and still pulls: refusing here would break the legitimate case of
    // several repositories that share one tree shape.
    const docs = await drain(reader)
    expect(docs.map((d) => d.id).sort()).toEqual([
      'gitlab:workbench-demo/repo-a/docs/design/a',
      'gitlab:workbench-demo/repo-b/docs/design/b',
    ])
    // Once per reader, not once per pull: a line repeated on every refresh is one nobody reads.
    await reader.pull()
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('says nothing when a declaration governs the one project it was written for', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const cfg: GitLabKbConfig = {
      ...config,
      declaration: { ingested: ['docs/design/**'], excluded: ['docs/plans/**'] },
    }
    const docs = await drain(
      new GitLabSourceReader(cfg, fakeFetch(routesFor({ 'docs/design/a.md': '# Design A' })).fn),
    )

    expect(warn).not.toHaveBeenCalled()
    expect(docs.map((d) => d.id)).toEqual([
      'gitlab:workbench-demo/ai-first-development/docs/design/a',
    ])
    warn.mockRestore()
  })

  it('says nothing for several projects when nothing is declared', async () => {
    // Anti-vacuity on the other side: the empty declaration ingests everything every project has, so
    // no document of a project the table was not written for can be dropped, and there is nothing to
    // warn about. A warning that fires for every multi-project deployment is one nobody reads.
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const cfg: GitLabKbConfig = { ...config, projects: twoProjects }
    const docs = await drain(new GitLabSourceReader(cfg, fakeFetch(twoProjectRoutes()).fn))

    expect(warn).not.toHaveBeenCalled()
    expect(docs.map((d) => d.id).sort()).toEqual([
      'gitlab:workbench-demo/repo-a/docs/design/a',
      'gitlab:workbench-demo/repo-b/docs/design/b',
    ])
    warn.mockRestore()
  })

  it('says nothing when every project but one brings its own declaration', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const cfg: GitLabKbConfig = {
      ...config,
      projects: twoProjects,
      declaration: { ingested: ['docs/design/**'], excluded: [] },
      projectDeclarations: { 'workbench-demo/repo-b': { ingested: ['topics/'], excluded: [] } },
    }
    new GitLabSourceReader(cfg, fakeFetch(twoProjectRoutes()).fn)
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('names only the projects that still share the declaration, and the way out', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const cfg: GitLabKbConfig = {
      ...config,
      projects: ['workbench-demo/repo-a', 'workbench-demo/repo-b', 'workbench-demo/own'],
      declaration: { ingested: ['docs/design/**'], excluded: [] },
      projectDeclarations: { 'workbench-demo/own': { ingested: ['topics/'], excluded: [] } },
    }
    new GitLabSourceReader(cfg, fakeFetch(twoProjectRoutes()).fn)
    expect(warn).toHaveBeenCalledTimes(1)
    const message = String(warn.mock.calls[0][0])
    expect(message).toContain('workbench-demo/repo-a')
    expect(message).toContain('workbench-demo/repo-b')
    expect(message).not.toContain('workbench-demo/own')
    expect(message).toContain('project=path')
    warn.mockRestore()
  })
})

describe('GitLabSourceReader with per-project settings', () => {
  const PK = 'bitbucket/PARUT/paradise-knowledge'
  const AIWB = 'workbench-demo/ai-workbench'
  const branchHead = (apiBase: string, branch: string) =>
    `${apiBase}/repository/commits?ref_name=${branch}&per_page=1`

  // Routes for one project on a named branch. The fake fetch matches by prefix, so every route here
  // carries the branch: a call made on the wrong branch finds no route and 404s.
  function branchRoutes(project: string, branch: string, files: Record<string, string>) {
    const api = apiFor(project)
    const routes: Record<string, Route> = {
      [branchHead(api, branch)]: { body: [{ id: `sha-${branch}` }] },
      [`${api}/repository/tree?recursive=true&ref=${branch}&`]: {
        body: Object.keys(files).map((p) => treeEntry(p)),
      },
    }
    for (const [path, markdown] of Object.entries(files)) {
      const encoded = encodeURIComponent(path)
      routes[`${api}/repository/files/${encoded}/raw?ref=${branch}`] = { body: markdown, raw: true }
      routes[`${api}/repository/commits?path=${encoded}&ref_name=${branch}&`] = {
        body: [{ committed_date: '2026-10-01T08:00:00Z' }],
      }
    }
    return routes
  }

  const twoBranches = () => ({
    ...branchRoutes(AIWB, 'develop', { 'docs/design/a.md': ENGLISH_PAGE }),
    ...branchRoutes(PK, 'master', {
      'projects/sampleapp/overview.md': GERMAN_PAGE,
      'topics/reach-b2c/keycloak-tier-setup.md': ENGLISH_PAGE,
      'plugin/skills/x.md': '# Skill',
      'README.md': '# pk',
    }),
  })

  it('reads every project on its own branch: head, tree, body, last commit and url', async () => {
    const cfg: GitLabKbConfig = {
      ...config,
      projects: [AIWB, PK],
      branch: 'develop',
      projectSettings: { [PK]: { branch: 'master' } },
    }
    const docs = await drain(new GitLabSourceReader(cfg, fakeFetch(twoBranches()).fn))

    const byId = Object.fromEntries(docs.map((d) => [d.id, d as { url: string }]))
    expect(Object.keys(byId).sort()).toEqual([
      `gitlab:${PK}/README`,
      `gitlab:${PK}/plugin/skills/x`,
      `gitlab:${PK}/projects/sampleapp/overview`,
      `gitlab:${PK}/topics/reach-b2c/keycloak-tier-setup`,
      `gitlab:${AIWB}/docs/design/a`,
    ])
    expect(byId[`gitlab:${PK}/README`].url).toBe(
      `https://git.example/${PK}/-/blob/master/README.md`,
    )
    expect(byId[`gitlab:${AIWB}/docs/design/a`].url).toBe(
      `https://git.example/${AIWB}/-/blob/develop/docs/design/a.md`,
    )
  })

  it('filters each project by its own declaration, and the others by the shared one', async () => {
    const cfg: GitLabKbConfig = {
      ...config,
      projects: [AIWB, PK],
      branch: 'develop',
      declaration: { ingested: ['docs/design/**'], excluded: [] },
      projectSettings: { [PK]: { branch: 'master' } },
      projectDeclarations: {
        [PK]: { ingested: ['projects/', 'topics/'], excluded: ['**/plugin/**'] },
      },
    }
    const { fn, calls } = fakeFetch(twoBranches())
    const docs = await drain(new GitLabSourceReader(cfg, fn))

    expect(docs.map((d) => d.id).sort()).toEqual([
      `gitlab:${PK}/projects/sampleapp/overview`,
      `gitlab:${PK}/topics/reach-b2c/keycloak-tier-setup`,
      `gitlab:${AIWB}/docs/design/a`,
    ])
    // Filtered on the listing, so the dropped pages cost no call.
    expect(calls.filter((c) => c.url.includes('README') || c.url.includes('plugin'))).toEqual([])
  })

  it('pins the language of one project and leaves the others to the page', async () => {
    const cfg: GitLabKbConfig = {
      ...config,
      projects: [AIWB, PK],
      branch: 'develop',
      projectSettings: { [AIWB]: { lang: 'zh' }, [PK]: { branch: 'master' } },
    }
    const docs = await drain(new GitLabSourceReader(cfg, fakeFetch(twoBranches()).fn))
    const lang = Object.fromEntries(
      docs.map((d) => [d.id, (d as { sourceLang: string }).sourceLang]),
    )

    expect(lang[`gitlab:${AIWB}/docs/design/a`]).toBe('zh')
    expect(lang[`gitlab:${PK}/projects/sampleapp/overview`]).toBe('de')
    expect(lang[`gitlab:${PK}/topics/reach-b2c/keycloak-tier-setup`]).toBe('en')
  })

  it('probes each project on its own branch, and short-circuits when neither moved', async () => {
    const cfg: GitLabKbConfig = {
      ...config,
      projects: [AIWB, PK],
      branch: 'develop',
      projectSettings: { [PK]: { branch: 'master' } },
    }
    const { fn, calls } = fakeFetch(twoBranches())
    const reader = new GitLabSourceReader(cfg, fn)
    const first = await reader.pull()
    await drainPull(first)
    first.commit()

    const before = calls.length
    expect((await reader.pull()).mode).toBe('unchanged')
    expect(calls.slice(before).map((c) => c.url)).toEqual([
      branchHead(apiFor(AIWB), 'develop'),
      branchHead(apiFor(PK), 'master'),
    ])
  })

  it('encodes the branch in every query string, since # & + % are legal in a branch name', async () => {
    const branch = 'kb/a#b&c+d%e'
    const cfg: GitLabKbConfig = {
      ...config,
      projects: [PK],
      projectSettings: { [PK]: { branch } },
    }
    const encoded = encodeURIComponent(branch)
    const { fn, calls } = fakeFetch(branchRoutes(PK, encoded, { 'projects/a.md': '# A' }))
    const docs = await drain(new GitLabSourceReader(cfg, fn))

    expect(docs.map((d) => d.id)).toEqual([`gitlab:${PK}/projects/a`])
    const queries = calls.map((c) => c.url.split('?')[1] ?? '')
    expect(queries).toHaveLength(4)
    for (const query of queries) {
      expect(query).toContain(encoded)
      expect(query).not.toContain('#')
    }
  })
})

// One project that cannot be read (membership missing, branch renamed, mirror gone) used to fail
// the whole reader: `pull()` probed every head first and the first non-2xx threw, so the ingestor
// dropped ai-workbench along with it, and the error named a path but not the project. Each project
// now fails on its own, and the documents it already has are kept rather than swept.
describe('GitLabSourceReader isolates a project that cannot be read', () => {
  const PK = 'bitbucket/PARUT/paradise-knowledge'
  const AIWB = 'workbench-demo/ai-workbench'
  const AIWB_API = apiFor(AIWB)
  const PK_API = apiFor(PK)
  const cfg: GitLabKbConfig = { ...config, projects: [AIWB, PK] }

  const both = () => ({
    ...routesFor({ 'docs/a.md': '# A' }, 'sha-a', AIWB_API),
    ...routesFor({ 'projects/p.md': '# P' }, 'sha-p', PK_API),
  })

  let warn: jest.SpyInstance
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
  })
  afterEach(() => warn.mockRestore())

  const warnings = () => warn.mock.calls.map((c) => String(c[0]))

  it('lists the readable project when another one 404s at its head probe, naming that project', async () => {
    const routes = both()
    routes[headUrl(PK_API)] = { body: { message: '404 Project Not Found' }, status: 404 }
    const reader = new GitLabSourceReader(cfg, fakeFetch(routes).fn)
    const pull = await reader.pull()

    expect(pull.mode).toBe('full')
    expect((await drainPull(pull)).map((d) => d.id)).toEqual([`gitlab:${AIWB}/docs/a`])
    expect(warnings().some((w) => w.includes(PK) && w.includes('404'))).toBe(true)
  })

  it('keeps the documents of the project it could not read out of the derived sweep', async () => {
    const routes = both()
    routes[headUrl(PK_API)] = { body: { message: '404 Project Not Found' }, status: 404 }
    const pull = await new GitLabSourceReader(cfg, fakeFetch(routes).fn).pull()
    await drainPull(pull)

    expect(pull.retains?.(`gitlab:${PK}/projects/p`)).toBe(true)
    expect(pull.retains?.(`gitlab:${AIWB}/docs/a`)).toBe(false)
  })

  it('isolates a project that fails mid-listing too, after its head answered', async () => {
    const routes = both()
    routes[`${PK_API}/repository/tree`] = { body: { message: '404 Tree Not Found' }, status: 404 }
    const pull = await new GitLabSourceReader(cfg, fakeFetch(routes).fn).pull()

    expect((await drainPull(pull)).map((d) => d.id)).toEqual([`gitlab:${AIWB}/docs/a`])
    expect(pull.retains?.(`gitlab:${PK}/projects/p`)).toBe(true)
    // GitLab's own sentence rides along: "Tree Not Found" and "Project Not Found" have different fixes.
    expect(warnings().some((w) => w.includes(PK) && w.includes('404 Tree Not Found'))).toBe(true)
  })

  it('does not hand a longer project path the shorter one`s failure', async () => {
    const nested: GitLabKbConfig = {
      ...config,
      projects: ['workbench-demo/kb', 'workbench-demo/kb/sub'],
    }
    const routes = {
      ...routesFor({ 'a.md': '# A' }, 'sha-a', apiFor('workbench-demo/kb')),
      ...routesFor({ 'b.md': '# B' }, 'sha-b', apiFor('workbench-demo/kb/sub')),
    }
    routes[headUrl(apiFor('workbench-demo/kb'))] = { body: {}, status: 403 }
    const pull = await new GitLabSourceReader(nested, fakeFetch(routes).fn).pull()
    await drainPull(pull)

    expect(pull.retains?.('gitlab:workbench-demo/kb/a')).toBe(true)
    expect(pull.retains?.('gitlab:workbench-demo/kb/sub/b')).toBe(false)
  })

  it('names the project in the error when every project fails', async () => {
    const routes = both()
    routes[headUrl(AIWB_API)] = { body: {}, status: 401 }
    routes[headUrl(PK_API)] = { body: {}, status: 404 }
    const reader = new GitLabSourceReader(cfg, fakeFetch(routes).fn)

    await expect(reader.pull()).rejects.toThrow(new RegExp(`${AIWB}.*401`))
    await expect(reader.pull()).rejects.toThrow(new RegExp(`${PK}.*404`))
  })

  it('does not commit the failed project, so its next readable pull re-lists it', async () => {
    const routes = both()
    routes[headUrl(PK_API)] = { body: {}, status: 404 }
    const { fn } = fakeFetch(routes)
    const reader = new GitLabSourceReader(cfg, fn)
    const first = await reader.pull()
    await drainPull(first)
    first.commit()

    // Still unreadable, the other project unchanged: nothing to do, and nothing swept.
    expect((await reader.pull()).mode).toBe('unchanged')

    // Readable again: listed in full, its documents with it.
    Object.assign(routes, routesFor({ 'projects/p.md': '# P' }, 'sha-p', PK_API))
    const third = await reader.pull()
    expect(third.mode).toBe('full')
    expect((await drainPull(third)).map((d) => d.id)).toEqual([
      `gitlab:${AIWB}/docs/a`,
      `gitlab:${PK}/projects/p`,
    ])
    expect(third.retains?.(`gitlab:${PK}/projects/p`)).toBe(false)
  })
})
