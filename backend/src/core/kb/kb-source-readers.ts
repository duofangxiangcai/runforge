import { ConfluenceSourceReader, parseConfluenceKbConfig } from './confluence-source-reader'
import { ErpNextArticleSourceReader, parseErpNextKbConfig } from './erpnext-article-source-reader'
import { GitLabSourceReader, parseGitLabKbConfig } from './gitlab-source-reader'
import { GitLabWikiSourceReader, parseGitLabWikiKbConfig } from './gitlab-wiki-source-reader'
import { parsePluginKbConfigs } from './plugin-kb-config'
import { PluginKbSourceReader } from './plugin-kb-source-reader'
import { MockSourceReader, type SourceReader } from './source-reader'

// The KB ingestion sources for this deployment (DESIGN-0014-C §mock|real). Each real source is bound
// when its env is present; any of them can run together (the ingestor pulls each reader
// independently). When none is configured the offline MockSourceReader drives the full demo corpus —
// no behaviour change. A source whose configuration does not parse throws, and so does this.
//
// `previous` is the list this one replaces when an integration setting changed: each new reader
// takes over the ingest state of the previous reader that lists the same documents
// (`SourceReader.adoptState`).
export function buildKbReaders(
  get: (key: string) => string | undefined,
  previous: readonly SourceReader[] = [],
): SourceReader[] {
  const { readers, failures } = buildKbSources(get, previous)
  if (failures.length > 0) {
    throw failures[0].error
  }
  return readers.length ? readers : [new MockSourceReader()]
}

// What KB_SOURCE_READERS binds: the reader list in effect, asked for at the start of each ingest
// run, because the list is rebuilt when the integration settings change (kb.module.ts).
export interface KbSourceReaders {
  readers(): SourceReader[]
}

export interface KbSourceFailure {
  source: string // which source, by name; never a configured value
  error: unknown
}

// Every configured source built on its own: one whose configuration does not parse contributes no
// reader and is reported in `failures`, and the others are bound regardless. Nothing configured is
// an empty list here; only `buildKbReaders` turns that into the demo corpus.
export function buildKbSources(
  get: (key: string) => string | undefined,
  previous: readonly SourceReader[] = [],
): { readers: SourceReader[]; failures: KbSourceFailure[] } {
  const readers: SourceReader[] = []
  const failures: KbSourceFailure[] = []
  for (const [source, build] of SOURCES) {
    try {
      readers.push(...build(get))
    } catch (error) {
      failures.push({ source, error })
    }
  }
  for (const reader of readers) {
    for (const old of previous) reader.adoptState?.(old)
  }
  return { readers, failures }
}

type Get = (key: string) => string | undefined

const SOURCES: readonly (readonly [string, (get: Get) => SourceReader[]])[] = [
  [
    'GitLab repositories',
    (get) => {
      const gitlab = parseGitLabKbConfig(get)
      return gitlab ? [new GitLabSourceReader(gitlab)] : []
    },
  ],
  // A separate reader from the one above, on the same instance and the same token: a GitLab wiki is
  // its own document tree, and `KB_GITLAB_WIKIS` is what turns it on. A deployment can run either
  // half alone — repositories without wikis, or wikis without repositories.
  [
    'GitLab wikis',
    (get) => {
      const wiki = parseGitLabWikiKbConfig(get)
      return wiki ? [new GitLabWikiSourceReader(wiki)] : []
    },
  ],
  [
    'ERPNext',
    (get) => {
      const erpnext = parseErpNextKbConfig(get)
      return erpnext ? [new ErpNextArticleSourceReader(erpnext)] : []
    },
  ],
  [
    'Confluence',
    (get) => {
      const confluence = parseConfluenceKbConfig(get)
      return confluence ? [new ConfluenceSourceReader(confluence)] : []
    },
  ],
  [
    'plugin KBs',
    (get) =>
      parsePluginKbConfigs(get)
        .filter((kb) => kb.modes.includes('ingested'))
        .map((kb) => new PluginKbSourceReader(kb)),
  ],
]

// One line for the boot log. Which sources a deployment actually ingests is decided by env that is
// set three layers away (chart overlay → ExternalSecret → pod), and every wrong answer looks the
// same from outside: a KB that answers, out of a corpus nobody named. A revoked token, a KB_-prefix
// typo and a deliberately inert source all land on the mock corpus here, silently, so the inventory
// is logged rather than inferred from the fact that search returns hits.
export function describeKbReaders(readers: SourceReader[]): string {
  const bound = readers.map((r) => `${r.constructor.name}(${r.sources().join('+')})`).join(', ')
  return readers.some((r) => r instanceof MockSourceReader)
    ? `${bound} — no real KB source is configured, so ingest drives the offline demo corpus`
    : `${bound} — a source missing from this list is NOT ingested, whatever its env suggests`
}
