import { ConfluenceSourceReader } from './confluence-source-reader'
import { ErpNextArticleSourceReader } from './erpnext-article-source-reader'
import { GitLabSourceReader } from './gitlab-source-reader'
import { GitLabWikiSourceReader } from './gitlab-wiki-source-reader'
import { buildKbReaders, describeKbReaders } from './kb-source-readers'
import { PluginKbSourceReader } from './plugin-kb-source-reader'
import { MockSourceReader } from './source-reader'

const getFrom =
  (env: Record<string, string>) =>
  (key: string): string | undefined =>
    env[key]

const GITLAB = {
  KB_GITLAB_BASE_URL: 'https://gitlab.example',
  KB_GITLAB_PROJECT: 'workbench-demo/docs',
  KB_GITLAB_TOKEN: 'glpat',
}
const ERPNEXT = {
  ERPNEXT_BASE_URL: 'https://erp.example',
  KB_ERPNEXT_API_KEY: 'k',
  KB_ERPNEXT_API_SECRET: 's',
}
const CONFLUENCE = {
  KB_CONFLUENCE_BASE_URL: 'https://example.atlassian.net',
  KB_CONFLUENCE_EMAIL: 'svc@de.example.com',
  KB_CONFLUENCE_TOKEN: 'tok',
}

describe('buildKbReaders', () => {
  it('binds both real readers when both are configured', () => {
    const readers = buildKbReaders(getFrom({ ...GITLAB, ...ERPNEXT }))
    expect(readers).toHaveLength(2)
    expect(readers[0]).toBeInstanceOf(GitLabSourceReader)
    expect(readers[1]).toBeInstanceOf(ErpNextArticleSourceReader)
  })

  it('binds only ERPNext when only ERPNext is configured', () => {
    const readers = buildKbReaders(getFrom(ERPNEXT))
    expect(readers).toHaveLength(1)
    expect(readers[0]).toBeInstanceOf(ErpNextArticleSourceReader)
  })

  it('falls back to the offline mock when neither real source is configured', () => {
    const readers = buildKbReaders(getFrom({}))
    expect(readers).toHaveLength(1)
    expect(readers[0]).toBeInstanceOf(MockSourceReader)
  })
})

describe('describeKbReaders', () => {
  it('names every bound reader with the sources it owns', () => {
    const line = describeKbReaders(buildKbReaders(getFrom({ ...GITLAB, ...ERPNEXT })))
    expect(line).toContain('GitLabSourceReader(gitlab)')
    expect(line).toContain('ErpNextArticleSourceReader(erpnext)')
    expect(line).not.toContain('demo corpus')
  })

  // The case the line exists for: a deployment that believes it ingests Confluence, whose token went
  // missing. Nothing else about the running app looks different.
  it('says the corpus is the offline demo one when no real source is configured', () => {
    const line = describeKbReaders(buildKbReaders(getFrom({})))
    expect(line).toContain('MockSourceReader')
    expect(line).toContain('no real KB source is configured')
  })
})

describe('buildKbReaders plugin-KBs', () => {
  it('adds a PluginKbSourceReader for each configured ingested plugin-KB', () => {
    const readers = buildKbReaders(
      (key) => ({ KB_PLUGIN_KBS: 'pk', KB_PLUGIN_KB_PK_REPO: '/repos/pk' })[key],
    )
    expect(readers.some((r) => r instanceof PluginKbSourceReader)).toBe(true)
  })

  // `some(...)` above is satisfied by the first KB alone, and every other fixture registers exactly one
  // KB — so a loop that bound only parsePluginKbConfigs()[0] would pass everything. With
  // `KB_PLUGIN_KBS=pk,reach` that drops `reach` out of ingestion entirely.
  it('binds a reader for every configured plugin-KB, not just the first', () => {
    const readers = buildKbReaders(
      getFrom({
        KB_PLUGIN_KBS: 'pk,reach',
        KB_PLUGIN_KB_PK_REPO: '/repos/pk',
        KB_PLUGIN_KB_REACH_REPO: '/repos/reach',
      }),
    )
    const pluginReaders = readers.filter((r) => r instanceof PluginKbSourceReader)
    expect(pluginReaders.flatMap((r) => r.sources())).toEqual(['pk', 'reach'])
  })

  it('falls back to the mock reader when nothing is configured', () => {
    const readers = buildKbReaders(() => undefined)
    expect(readers.some((r) => r instanceof PluginKbSourceReader)).toBe(false)
  })
})

describe('buildKbReaders GitLab wiki', () => {
  // The wiki reader shares the repository reader's base URL and token, so KB_GITLAB_WIKIS is the
  // only thing that distinguishes "ingest this instance's repositories" from "ingest its wikis".
  const WIKIS = { ...GITLAB, KB_GITLAB_WIKIS: 'workbench-demo/general-wiki' }

  it('binds the wiki reader alongside the repository reader', () => {
    const readers = buildKbReaders(getFrom(WIKIS))
    expect(readers).toHaveLength(2)
    expect(readers[0]).toBeInstanceOf(GitLabSourceReader)
    expect(readers[1]).toBeInstanceOf(GitLabWikiSourceReader)
  })

  // A deployment that ingests repositories only must not gain a wiki reader by having a base URL
  // and a token — those it has either way.
  it('does not bind the wiki reader without a wiki list', () => {
    const readers = buildKbReaders(getFrom(GITLAB))
    expect(readers.some((r) => r instanceof GitLabWikiSourceReader)).toBe(false)
  })

  it('binds the wiki reader alone for a deployment that ingests no repository', () => {
    const readers = buildKbReaders(
      getFrom({
        KB_GITLAB_BASE_URL: GITLAB.KB_GITLAB_BASE_URL,
        KB_GITLAB_TOKEN: GITLAB.KB_GITLAB_TOKEN,
        KB_GITLAB_WIKIS: 'workbench-demo/general-wiki',
      }),
    )
    expect(readers).toHaveLength(1)
    expect(readers[0]).toBeInstanceOf(GitLabWikiSourceReader)
  })

  it('lists the wiki source it fully owns, which is the tombstone scope of a full pull', () => {
    const readers = buildKbReaders(getFrom(WIKIS))
    const wiki = readers.find((r) => r instanceof GitLabWikiSourceReader)
    expect(wiki?.sources()).toEqual(['wiki'])
  })
})

describe('buildKbReaders Confluence', () => {
  it('binds the Confluence reader when it is configured', () => {
    const readers = buildKbReaders(getFrom(CONFLUENCE))
    expect(readers).toHaveLength(1)
    expect(readers[0]).toBeInstanceOf(ConfluenceSourceReader)
  })

  it('binds Confluence alongside the other real readers', () => {
    const readers = buildKbReaders(getFrom({ ...GITLAB, ...ERPNEXT, ...CONFLUENCE }))
    expect(readers.some((r) => r instanceof ConfluenceSourceReader)).toBe(true)
    expect(readers).toHaveLength(3)
  })

  it('does not bind Confluence when its config is incomplete', () => {
    const readers = buildKbReaders(getFrom({ ...CONFLUENCE, KB_CONFLUENCE_TOKEN: '' }))
    expect(readers.some((r) => r instanceof ConfluenceSourceReader)).toBe(false)
  })
})

// The list is rebuilt when an integration setting changes; each reader that lists the same documents
// as its predecessor keeps the predecessor's committed fingerprint, and only those.
describe('buildKbReaders hands ingest state to the rebuilt list', () => {
  const ENV = {
    ...GITLAB,
    KB_GITLAB_WIKIS: 'workbench-demo/general-wiki',
    ...CONFLUENCE,
    KB_PLUGIN_KBS: 'pk,reach',
    KB_PLUGIN_KB_PK_REPO: '/repos/pk',
    KB_PLUGIN_KB_REACH_REPO: '/repos/reach',
  }
  type Stateful = { committedFingerprint: string | null }
  const stateOf = (r: unknown) => (r as Stateful).committedFingerprint
  const committed = (env: Record<string, string>) => {
    const readers = buildKbReaders(getFrom(env))
    for (const [i, r] of readers.entries())
      (r as unknown as Stateful).committedFingerprint = `fp-${i}`
    return readers
  }
  const pick = (readers: unknown[]) => ({
    wiki: readers.find((r) => r instanceof GitLabWikiSourceReader),
    confluence: readers.find((r) => r instanceof ConfluenceSourceReader),
    plugins: readers.filter((r) => r instanceof PluginKbSourceReader),
  })

  it('keeps the state of every source that did not change, a rotated token included', () => {
    const previous = committed(ENV)
    const before = pick(previous)
    const after = pick(buildKbReaders(getFrom({ ...ENV, KB_GITLAB_TOKEN: 'rotated' }), previous))
    expect(stateOf(after.wiki)).not.toBeNull()
    expect(stateOf(after.wiki)).toBe(stateOf(before.wiki))
    expect(stateOf(after.confluence)).toBe(stateOf(before.confluence))
    expect(after.plugins.map(stateOf)).toEqual(before.plugins.map(stateOf))
  })

  it('starts a source whose listing changed from nothing', () => {
    const previous = committed(ENV)
    const after = pick(
      buildKbReaders(getFrom({ ...ENV, KB_GITLAB_WIKIS: 'workbench-demo/sampleapp' }), previous),
    )
    expect(stateOf(after.wiki)).toBeNull()
    expect(stateOf(after.confluence)).not.toBeNull()
  })
})
