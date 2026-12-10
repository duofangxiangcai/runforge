import { confluenceAuthHeader } from '../../connector-credentials/connector-credential'
import { contentHash } from './chunking'
import { htmlToMarkdown } from './html-to-markdown'
import type { ContractLang } from './kb-read'
import { sameTitle, type KbSource, type SourceChange, type SourceDocument } from './kb-shape'
import { parseConfiguredLang, resolveSourceLang } from './language'
import { iterate, sameListing, type Pull, type SourceReader } from './source-reader'
import { byCodeUnit } from '../order.util'
import { parseEnvNumber } from '../util/env-number'
import { stripTrailingSlashes } from '../util/trailing-slash'

// The **real** Confluence Cloud source client behind the SourceReader seam (design
// 2026-07-24-kb-confluence-source §3). One deployment-level service token reads every space; whatever
// it can read becomes the corpus. Pull shape mirrors ERPNext/GitLab: list all spaces' pages+blogposts
// with a cheap (id, version) listing → fingerprint short-circuit to `unchanged`; on change, stream each
// content's storage-format body (converted to Markdown) through a sliding prefetch window (O(window)
// memory). A full stream re-lists everything, so the ingestor's source-scoped tombstone derivation stays
// correct (a deleted/removed page is tombstoned). The token stays server-side and is used read-only.
//
// What LANGUAGE it ingests a page as is decided per PAGE, like every other reader's (`language.ts`,
// developer ruling 4 of 2026-09-17 on finding 39). A deployment may still pin the whole space set
// with KB_CONFLUENCE_LANG, which then wins over the profile.

export interface ConfluenceKbConfig {
  baseUrl: string // e.g. https://example-company.atlassian.net (no trailing slash); reader appends /wiki
  token: string // service-account Atlassian scoped API token (bearer auth; reads everything it can see)
  concurrency: number // KB_REFRESH_CONCURRENCY: prefetch window for full pulls
  // KB_CONFLUENCE_LANG: the language EVERY page this token can see is written in, when the deployment
  // knows it. Absent is the ordinary case and means "ask the page" (`resolveSourceLang`): one token
  // reads every space it has access to, so the corpus is whatever those spaces contain, and a
  // Confluence instance is exactly the kind of source that has no single language rule.
  lang?: ContractLang
  // KB_CONFLUENCE_SELECTION: which spaces and pages the import may take (see `parseSelection`). Absent
  // means nothing is selected and the first import is refused; the token reading everything it can see
  // is no longer the corpus by default.
  selection?: ConfluenceSelection
  // KB_CONFLUENCE_APPROVED_SELECTION: the digest of the selection a person has looked at and approved
  // (the first-import gate). The pull stops with that digest in its message until it matches.
  approvedSelection?: string
}

// One entry is a space key (every page and blogpost of that space), a `KEY:pageId` pair (that one
// page) or `*` (every space the token sees, spelled out so it is a choice and not a default).
export interface ConfluenceSelection {
  spaces: string[]
  pages: { spaceKey: string; id: string }[]
  all: boolean
}

export function parseSelection(raw: string | undefined): ConfluenceSelection | undefined {
  const entries = (raw ?? '')
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean)
  if (!entries.length) {
    return undefined
  }
  const selection: ConfluenceSelection = { spaces: [], pages: [], all: false }
  for (const entry of entries) {
    if (entry === '*') {
      selection.all = true
    } else if (/^[A-Za-z0-9_~-]+$/.test(entry)) {
      selection.spaces.push(entry)
    } else if (/^[A-Za-z0-9_~-]+:\d+$/.test(entry)) {
      const [spaceKey, id] = entry.split(':')
      selection.pages.push({ spaceKey, id })
    } else {
      throw new Error(`KB_CONFLUENCE_SELECTION: "${entry}" is not a space key, KEY:pageId or *`)
    }
  }
  return selection
}

// The digest a person approves: the normalised selection, order and duplicates removed.
export function selectionDigest(selection: ConfluenceSelection): string {
  const parts = [
    ...(selection.all ? ['*'] : []),
    ...selection.spaces,
    ...selection.pages.map((p) => `${p.spaceKey}:${p.id}`),
  ]
  return contentHash([...new Set(parts)].sort(byCodeUnit).join(','))
}

function selects(selection: ConfluenceSelection, spaceKey: string, id?: string): boolean {
  return (
    selection.all ||
    selection.spaces.includes(spaceKey) ||
    (id !== undefined && selection.pages.some((p) => p.spaceKey === spaceKey && p.id === id))
  )
}

// Env → config, or null when the Confluence source isn't configured (buildKbReaders then omits it).
export function parseConfluenceKbConfig(
  get: (key: string) => string | undefined,
): ConfluenceKbConfig | null {
  const baseUrl = stripTrailingSlashes(get('KB_CONFLUENCE_BASE_URL'))
  const token = get('KB_CONFLUENCE_TOKEN')
  if (!baseUrl || !token) {
    return null
  }
  const concurrency = parseEnvNumber(get('KB_REFRESH_CONCURRENCY'), 3, {
    integer: true,
    min: 0,
    exclusive: true,
  })
  return {
    baseUrl,
    token,
    concurrency,
    lang: parseConfiguredLang(get('KB_CONFLUENCE_LANG'), 'KB_CONFLUENCE_LANG'),
    selection: parseSelection(get('KB_CONFLUENCE_SELECTION')),
    approvedSelection: get('KB_CONFLUENCE_APPROVED_SELECTION')?.trim() || undefined,
  }
}

interface ListedItem {
  id: string
  spaceKey: string
  spaceName: string
  title: string
  version: number
  webui: string
}

const SPACE_PAGE = 25
const CONTENT_PAGE = 50

// What a page gets when neither the deployment nor the page itself says anything (see `document`).
// The old hardcode on purpose: a page the profile cannot read is a page nothing is known about, and
// giving it the value it carried before detection existed keeps this change from inventing an answer
// where it has none.
const UNPROFILABLE_LANG: ContractLang = 'en'

export class ConfluenceSourceReader implements SourceReader {
  // Sorted (id|version) digest the index last successfully applied (advanced only by commit()).
  private committedFingerprint: string | null = null

  constructor(
    private readonly config: ConfluenceKbConfig,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  sources(): KbSource[] {
    return ['confluence']
  }

  adoptState(previous: SourceReader): void {
    if (
      previous instanceof ConfluenceSourceReader &&
      sameListing(previous.config, this.config, 'token')
    ) {
      this.committedFingerprint = previous.committedFingerprint
    }
  }

  async pull(): Promise<Pull> {
    const selection = this.config.selection
    if (!selection) {
      throw new Error(
        'Confluence KB source: nothing is selected. Set KB_CONFLUENCE_SELECTION ' +
          '(space keys, KEY:pageId, or *) and approve it with KB_CONFLUENCE_APPROVED_SELECTION.',
      )
    }
    const spaces = (await this.listSpaces()).filter(
      (s) => selects(selection, s.key) || selection.pages.some((p) => p.spaceKey === s.key),
    )
    const listed: ListedItem[] = []
    for (const space of spaces) {
      const items = [
        ...(await this.listContent(space, 'page')),
        ...(await this.listContent(space, 'blogpost')),
      ]
      listed.push(...items.filter((i) => selects(selection, space.key, i.id)))
    }
    // First-import gate: the listing is cheap (no bodies), so the refusal can say what would be taken.
    const digest = selectionDigest(selection)
    if (this.config.approvedSelection !== digest) {
      throw new Error(
        `Confluence KB source: the selection is not approved (${listed.length} items in ` +
          `${spaces.length} spaces would be imported). After reviewing it, set ` +
          `KB_CONFLUENCE_APPROVED_SELECTION=${digest}.`,
      )
    }
    const fingerprint = fingerprintOf(listed)
    if (fingerprint === this.committedFingerprint) {
      return { mode: 'unchanged', changes: iterate([]), commit: () => {} }
    }
    const commit = (): void => {
      this.committedFingerprint = fingerprint
    }
    return { mode: 'full', changes: this.streamAll(listed), commit }
  }

  private async listSpaces(): Promise<{ key: string; name: string }[]> {
    const spaces: { key: string; name: string }[] = []
    let start = 0
    for (;;) {
      const res = await this.call(`/rest/api/space?limit=${SPACE_PAGE}&start=${start}`)
      const body = (await res.json()) as { results?: { key?: string; name?: string }[] }
      const results = body.results ?? []
      for (const s of results) {
        if (s.key) {
          spaces.push({ key: s.key, name: s.name || s.key })
        }
      }
      if (results.length < SPACE_PAGE) {
        break
      }
      start += SPACE_PAGE
    }
    return spaces
  }

  private async listContent(
    space: { key: string; name: string },
    type: 'page' | 'blogpost',
  ): Promise<ListedItem[]> {
    const items: ListedItem[] = []
    let start = 0
    for (;;) {
      const res = await this.call(
        `/rest/api/content?spaceKey=${encodeURIComponent(space.key)}&type=${type}` +
          `&status=current&expand=version&limit=${CONTENT_PAGE}&start=${start}`,
      )
      const body = (await res.json()) as {
        results?: {
          id?: string
          title?: string
          version?: { number?: number }
          _links?: { webui?: string }
        }[]
      }
      const results = body.results ?? []
      for (const r of results) {
        if (!r.id) {
          continue
        }
        items.push({
          id: r.id,
          spaceKey: space.key,
          spaceName: space.name,
          title: r.title || r.id,
          version: r.version?.number ?? 0,
          webui: r._links?.webui ?? '',
        })
      }
      if (results.length < CONTENT_PAGE) {
        break
      }
      start += CONTENT_PAGE
    }
    return items
  }

  // Sliding prefetch window: at most `concurrency` body fetches in flight, O(window) memory
  // (same shape as GitLabSourceReader.streamFull).
  private async *streamAll(listed: ListedItem[]): AsyncIterable<SourceChange> {
    const window: Promise<SourceDocument>[] = []
    let next = 0
    const fill = (): void => {
      while (window.length < this.config.concurrency && next < listed.length) {
        const doc = this.document(listed[next++])
        // An abandoned prefetch rejection (generator exits early) must not crash the process; the awaited
        // copy still rejects so real errors propagate.
        doc.catch(() => undefined)
        window.push(doc)
      }
    }
    fill()
    while (window.length) {
      const doc = await window.shift()!
      fill()
      yield doc
    }
  }

  private async document(item: ListedItem): Promise<SourceDocument> {
    const res = await this.call(
      `/rest/api/content/${encodeURIComponent(item.id)}?expand=body.storage,version,ancestors`,
    )
    const body = (await res.json()) as {
      title?: string
      body?: { storage?: { value?: string } }
      version?: { when?: string }
      ancestors?: { title?: string }[]
      _links?: { webui?: string }
    }
    const title = body.title || item.title
    const ancestors = (body.ancestors ?? []).map((a) => a.title || '').filter(Boolean)
    const webui = body._links?.webui || item.webui
    // Profiled on the CONVERTED markdown rather than on the storage-format HTML: the tag names,
    // attributes and the `ac:`/`ri:` macro vocabulary of that format are English in every space, and
    // a profile that read them would answer English for the whole of Confluence.
    const markdown = htmlToMarkdown(body.body?.storage?.value ?? '')
    return {
      id: `confluence:${item.spaceKey}/${item.id}`,
      source: 'confluence',
      url: `${this.config.baseUrl}/wiki${webui}`,
      // The same title string serves all three languages, and only the body in the page's own
      // `sourceLang` is `authoritative` (kb-read's contract), so nothing is mislabelled as a
      // translation.
      //
      // This used to be justified with "Confluence bodies are English-authored", which was the same
      // unmeasured claim as the hardcoded `sourceLang` beside it and died with it. The reason
      // survives the correction unchanged, because it never depended on WHICH language the page is
      // in: a Confluence title is written in the page's own language, and copying it into all three
      // slots states a title, never a translation.
      title: sameTitle(title),
      // Per page, off the page's own text (developer ruling 4 of 2026-09-17 on finding 39). The
      // hardcoded 'en' this replaces was a claim about every space the service token can read, made
      // by a reader that had never looked at one of them.
      sourceLang: resolveSourceLang(markdown, this.config.lang, UNPROFILABLE_LANG),
      markdown,
      // version.when should always be present; the pull time is an honest fallback.
      sourceLastModified: body.version?.when ?? new Date().toISOString(),
      // The space is the top browse folder, then the page's ancestor titles; the page itself is the leaf.
      path: [item.spaceName, ...ancestors],
    }
  }

  private async call(path: string): Promise<Response> {
    const res = await this.fetchFn(`${this.config.baseUrl}/wiki${path}`, {
      headers: {
        Authorization: confluenceAuthHeader(this.config.token),
        Accept: 'application/json',
      },
    })
    if (!res.ok) {
      throw new Error(`Confluence KB source: ${res.status} ${res.statusText} for ${path}`)
    }
    return res
  }
}

// Cheap unchanged-detector: sorted (id, version) pairs hashed. A new/changed/removed content item
// changes the digest, so an unchanged round is detected without fetching or embedding any body.
function fingerprintOf(items: ListedItem[]): string {
  const pairs = items.map((i) => `${i.id}|${i.version}`).sort(byCodeUnit)
  return contentHash(pairs.join('\n'))
}
