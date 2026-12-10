import { resolveGitLabBaseUrl } from '../gitlab/gitlab-base-url'
import { GitLabHttpClient, GitLabHttpError } from '../gitlab/gitlab-http-client'
import { contentHash, firstH1 } from './chunking'
import {
  sameTitle,
  type KbSource,
  type SourceChange,
  type SourceDocument,
  type TrilingualTitle,
} from './kb-shape'
import { iterate, sameListing, type Pull, type SourceReader } from './source-reader'
import { isMarkdownWikiFormat, wikiPagePath } from './wiki-page-path'
import { wikiDocumentId } from './write/write-corpus'
import { byCodeUnit } from '../order.util'

// The **GitLab wiki** source client behind the SourceReader seam — the reader `write-corpus.ts`
// called "the seam a wiki reader plugs into" and recorded the absence of: until this file existed,
// the store held `gitlab:`, `confluence:` and `erpnext:` documents and no wiki page at
// all, so in a real deployment the corpus of `UC-KNOW-28`'s duplicate check was an EMPTY LIST and
// `UC-KNOW-22`'s event backstop answered undefined for every page. Both failures were silent by
// design (a refusal there would take the whole write path down), which is why their end is a reader
// rather than a fix.
//
// It is a DIFFERENT source from `gitlab-source-reader.ts`, which ingests the markdown files of a
// git repository. A wiki is its own document tree with its own identity (`wiki-page-path.ts`), and
// the write gate addresses its pages by `wiki:<wiki>/<page path>` — so the two cannot share a
// source id without the gate's corpus reading repository files as wiki pages.
//
// Pull shape: ONE list call per wiki carries the pages AND their content
// (`/wikis?with_content=1`), the pages are fingerprinted, and an unchanged fingerprint
// short-circuits to `unchanged` exactly as the sibling readers do. On change the same already-fetched
// content streams out as a `full` listing, so a page costs no second API call. A full stream re-lists
// every configured wiki, which keeps the ingestor's source-scoped tombstone derivation correct: no
// wiki can tombstone another's pages, and dropping a wiki from the config cleanly removes its pages.
// The fingerprint advances only via `commit()`, which the ingestor calls after the whole pull
// applied, so a failed round is rescanned next time. The token stays server-side and is used
// read-only.
//
// TWO HONEST LIMITS, recorded here because neither is visible from the outside:
//
//   * **A pull holds the whole wiki corpus in memory.** The three sibling readers keep ingest memory
//     at O(prefetch window) by listing cheaply and fetching bodies through a sliding window. This
//     reader cannot: GitLab's wiki API exposes no per-page version or timestamp, so the only thing
//     that can tell an unchanged wiki from a changed one is the CONTENT, and the content therefore
//     has to be in hand before the decision is made. `with_content=1` makes that one call instead of
//     one per page, which is the cheaper half of the same trade. For the rules wikis this reader
//     exists for — some hundreds of small markdown pages — that is kilobytes; a wiki of a different
//     order would need the git transport instead (`write/git-workspace.ts` already clones one).
//   * **`sourceLastModified` is "first seen", not "last edited".** The wiki API returns no
//     timestamp, and inventing one from the pull clock is the honest remainder: because the ingestor
//     skips a document whose `contentHash` is unchanged, the stored value is the time this index
//     first saw THAT text rather than a fresh clock on every scan. A browse listing ordered by it is
//     therefore ordered by when the index noticed a page, which is close enough to be useful and
//     wrong enough to be written down.

export interface GitLabWikiKbConfig {
  // e.g. https://gitlab.example.com (no trailing slash).
  baseUrl: string
  // One or more wikis, as paths-with-namespace of the projects that own them, e.g.
  // ['workbench-demo/general-wiki', 'workbench-demo/sampleapp']. This is the `wiki` the write gate passes around and the
  // one `layer.ts` classifies against, so it is the project path WITH its namespace and not a bare
  // name (`write-corpus.ts:comparableWikis` sets out at length what the bare name costs).
  wikis: string[]
  // Read-only access token with `read_api` for every listed wiki's project.
  token: string
}

// Env → config, or null when no wiki is configured (`buildKbReaders` then omits this reader).
//
// The base URL and the token are the GitLab ones this deployment already reads repositories with:
// the wikis live on the same instance and are read by the same credential, so a second pair of
// variables would be two places to rotate one token and two ways to point half the KB at the wrong
// host. `KB_GITLAB_WIKIS` is the only variable this reader adds, and it is what turns it on.
export function parseGitLabWikiKbConfig(
  get: (key: string) => string | undefined,
): GitLabWikiKbConfig | null {
  const baseUrl = resolveGitLabBaseUrl(
    { GITLAB_BASE_URL: get('GITLAB_BASE_URL'), KB_GITLAB_BASE_URL: get('KB_GITLAB_BASE_URL') },
    'KB_GITLAB_BASE_URL',
  )
  const token = get('KB_GITLAB_TOKEN')
  const wikisRaw = get('KB_GITLAB_WIKIS')
  if (!baseUrl || !token || !wikisRaw) {
    return null
  }
  const wikis = wikisRaw
    .split(',')
    .map((w) => w.trim())
    .filter(Boolean)
  if (!wikis.length) {
    return null
  }
  return { baseUrl, wikis, token }
}

// One listed wiki page, with its content: what a single `with_content=1` call already hands over.
interface WikiPage {
  wiki: string
  slug: string
  title: string
  format?: string
  content: string
}

const PAGE_SIZE = 100
// Listing pages followed per wiki list: 20000 entries, far above any real wiki.
const KB_LISTING_MAX_PAGES = 200

export class GitLabWikiSourceReader implements SourceReader {
  // Content digest over every page of every configured wiki that the index last successfully applied
  // (advanced only by commit()). Null until the first committed pull.
  private committedFingerprint: string | null = null

  private readonly gl: GitLabHttpClient

  constructor(
    private readonly config: GitLabWikiKbConfig,
    fetchFn: typeof fetch = fetch,
  ) {
    this.gl = new GitLabHttpClient({
      baseUrl: config.baseUrl,
      token: config.token,
      fetchFn: (url, init) => fetchFn(url, init),
      maxPages: KB_LISTING_MAX_PAGES,
    })
  }

  // ONE source for every configured wiki, which is what makes the tombstone derivation of a `full`
  // pull correct: this reader lists all of them, so the ingestor may tombstone any `wiki:` document
  // the listing did not renew.
  sources(): KbSource[] {
    return ['wiki']
  }

  // Same instance and the same wikis: the committed digest still describes what the index holds.
  adoptState(previous: SourceReader): void {
    if (
      previous instanceof GitLabWikiSourceReader &&
      sameListing(previous.config, this.config, 'token')
    ) {
      this.committedFingerprint = previous.committedFingerprint
    }
  }

  async pull(): Promise<Pull> {
    const pages: WikiPage[] = []
    for (const wiki of this.config.wikis) {
      pages.push(...(await this.list(wiki)))
    }
    const fingerprint = fingerprintOf(pages)
    if (fingerprint === this.committedFingerprint) {
      return { mode: 'unchanged', changes: iterate([]), commit: () => {} }
    }
    const commit = (): void => {
      this.committedFingerprint = fingerprint
    }
    return { mode: 'full', changes: this.stream(pages), commit }
  }

  // The pages of one wiki, markdown only. GitLab's wiki list endpoint answers in one response today
  // (it carries no pagination headers), and `x-next-page` is followed anyway for the same reason
  // `gitlab-source-reader.ts:tree` follows it: a listing that silently stops at the first page would
  // drop the rest of the wiki from the `full` stream, and the ingestor would then TOMBSTONE every
  // page it did not see.
  private async list(wiki: string): Promise<WikiPage[]> {
    const pages: WikiPage[] = []
    const { items: listed, truncated } = await this.call(() =>
      this.gl.paginateResult<{
        slug?: string
        title?: string
        format?: string
        content?: string
      }>(`/projects/${encodeURIComponent(wiki)}/wikis`, { with_content: 1, per_page: PAGE_SIZE }),
    )
    // A partial listing would make the `full` pull tombstone every page past the cut: fail instead.
    if (truncated) {
      throw new Error(
        `GitLab KB wiki source: the page list of ${wiki} exceeds the ${KB_LISTING_MAX_PAGES}-page ` +
          'listing cap; the pull failed and nothing was tombstoned',
      )
    }
    for (const entry of listed) {
      // Two filters, two different questions, the same split `gitlab-source-reader.ts` makes about
      // the `.md` extension: a page with no slug names nothing this index can address, and a page
      // whose format is not markdown is not prose this pipeline can chunk.
      if (!entry.slug || !isMarkdownWikiFormat(entry.format)) {
        continue
      }
      pages.push({
        wiki,
        slug: entry.slug,
        // The wiki's own page title, and only the FALLBACK for the document title: a page that
        // opens with a `# ` heading is titled by it, as in every other reader.
        title: entry.title || entry.slug,
        format: entry.format,
        content: entry.content ?? '',
      })
    }
    return pages
  }

  // Lazily, so the documents are not a second copy of the corpus alongside `pages`.
  private async *stream(pages: WikiPage[]): AsyncIterable<SourceChange> {
    for (const page of pages) {
      yield this.document(page)
    }
  }

  private document(page: WikiPage): SourceDocument {
    // THE page identity, and the one thing in this file that must not be spelled locally: it is the
    // id the write gate's corpus reader parses back and the path `layer.ts` classifies. See
    // `wiki-page-path.ts` for why it is the file path and not the slug.
    const path = wikiPagePath(page.slug, page.format)
    return {
      id: wikiDocumentId(page.wiki, path),
      source: 'wiki',
      url: `${this.config.baseUrl}/${page.wiki}/-/wikis/${page.slug}`,
      title: titleOf(page.content, page.title),
      sourceLang: 'en',
      markdown: page.content,
      // No timestamp exists to read — see the second honest limit in the file header.
      sourceLastModified: new Date().toISOString(),
      // The wiki's short name is the top browse folder, then the page's own directories; the page
      // itself is the leaf. Same shape as the repository reader, so the two trees read alike.
      path: [wikiLabel(page.wiki), ...path.split('/').slice(0, -1)],
    }
  }

  // Keeps this reader's own error text for a refused call (callers and specs read it).
  private async call<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run()
    } catch (err) {
      if (err instanceof GitLabHttpError) {
        throw new Error(
          `GitLab wiki KB source: ${err.status} for ${err.path.replace(/^.*?(\/wikis)/, '$1')}`,
        )
      }
      throw err
    }
  }
}

// The unchanged-detector. Sorted `(wiki, slug, content digest)` triples hashed: a new, edited,
// renamed or removed page changes the digest, so an unchanged round costs one list call per wiki and
// no embedding at all.
//
// It is the CONTENT and not a version because GitLab's wiki API exposes neither a version nor a
// timestamp (file header, first limit). `contentHash` is the same function the ingestor uses as its
// own skip-unchanged key, so a digest collision is bounded by a property the pipeline already rests
// on rather than by a new one introduced here.
function fingerprintOf(pages: WikiPage[]): string {
  const triples = pages.map((p) => `${p.wiki}|${p.slug}|${contentHash(p.content)}`).sort(byCodeUnit)
  return contentHash(triples.join('\n'))
}

// The wiki's short name (last path segment) — the label of its top browse folder.
function wikiLabel(wiki: string): string {
  return wiki.split('/').pop() || wiki
}

// Title from the first `# ` heading, falling back to the wiki's own page title. The corpus is
// English-authored; the same string serves all three title languages — only the `en` body is
// `authoritative` (kb-read's contract), so nothing is mislabelled as a translation.
function titleOf(markdown: string, fallback: string): TrilingualTitle {
  const heading = firstH1(markdown)
  const title = heading || fallback
  return sameTitle(title)
}
