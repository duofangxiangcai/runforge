import { Logger } from '@nestjs/common'
import { erpnextAuthHeader } from '../../connector-credentials/connector-credential'
import { HD_ARTICLE, HD_ARTICLE_CATEGORY } from '../../relay/erpnext-doctypes'
import type { FrappeDoc, FrappeRestClient } from '../connectors/frappe'
import { HttpFrappeRestClient } from '../connectors/http-frappe-rest-client'
import { byCodeUnit } from '../order.util'
import { httpOrigin } from '../secrets/http-origin'
import { stripTrailingSlashes } from '../util/trailing-slash'
import { contentHash } from './chunking'
import { htmlToMarkdown } from './html-to-markdown'
import type { ContractLang } from './kb-read'
import { sameTitle, type KbSource, type SourceChange, type SourceDocument } from './kb-shape'
import { parseConfiguredLang, resolveSourceLang } from './language'
import { iterate, type Pull, type SourceReader } from './source-reader'

// The **real** ERPNext Helpdesk Knowledge Base client behind the SourceReader seam (spec
// 2026-06-10-kb-gitlab-real-source's sibling for ERPNext). It lists published `HD Article`s via the
// shared Frappe REST client and projects each into the KB read contract; bodies are HTML, so they are
// converted to Markdown for the chunk/embed pipeline. Pull shape: a full listing every refresh,
// short-circuited to `unchanged` by a cheap (name, modified) fingerprint. Deletions/unpublishes are
// handled by the ingestor's full-pull tombstone derivation (an absent article is tombstoned). The
// API key stays server-side and is used read-only.
//
// What LANGUAGE it ingests an article as is decided per ARTICLE, like every other reader's
// (`language.ts`, developer ruling 4 of 2026-09-17 on finding 39). A helpdesk knowledge base often
// does have one house language, so KB_ERPNEXT_LANG pins it and then wins over the profile.

export { HD_ARTICLE, HD_ARTICLE_CATEGORY }

export interface ErpNextKbConfig {
  baseUrl: string // e.g. https://cids-erpnext.example (no trailing slash)
  apiKey: string // KB-dedicated read-only API key
  apiSecret: string // its secret
  // KB_ERPNEXT_LANG: the language every published article is written in, when the deployment knows
  // it. Absent means "ask the article" (`resolveSourceLang`), which is the honest default: the
  // support desk this reads from answers customers in the language they wrote in.
  lang?: ContractLang
}

// What an article gets when neither the deployment nor the article itself says anything (see
// `toDocument`). The old hardcode on purpose: an article the profile cannot read is one nothing is
// known about, and giving it the value it carried before detection existed keeps this change from
// inventing an answer where it has none.
const UNPROFILABLE_LANG: ContractLang = 'en'

// Env → config, or null when the KB ERPNext source isn't configured (the factory then omits it).
// Base URL falls back to the relay's ERPNEXT_BASE_URL. The KB-dedicated key pair wins. Without a
// complete one the deployment's global key (ERPNEXT_API_KEY + ERPNEXT_API_SECRET) is used, on two
// conditions: KB_ERPNEXT_BASE_URL is set, so the source is switched on deliberately and not as a side
// effect of configuring the relay; and it names ERPNEXT_BASE_URL's own host, the one that key is a
// credential for. Pairs are never mixed.
export function parseErpNextKbConfig(
  get: (key: string) => string | undefined,
): ErpNextKbConfig | null {
  const baseUrl = stripTrailingSlashes(get('KB_ERPNEXT_BASE_URL') ?? get('ERPNEXT_BASE_URL'))
  if (!baseUrl) {
    return null
  }
  const pair = kbKeyPair(get) ?? globalKeyPair(get)
  if (!pair) {
    return null
  }
  return {
    baseUrl,
    ...pair,
    lang: parseConfiguredLang(get('KB_ERPNEXT_LANG'), 'KB_ERPNEXT_LANG'),
  }
}

type KeyPair = { apiKey: string; apiSecret: string }

// Half a KB pair is a misconfiguration, not an absence: said once per build, naming keys only.
function kbKeyPair(get: (key: string) => string | undefined): KeyPair | null {
  const apiKey = get('KB_ERPNEXT_API_KEY')
  const apiSecret = get('KB_ERPNEXT_API_SECRET')
  if (apiKey && apiSecret) return { apiKey, apiSecret }
  if (apiKey || apiSecret) {
    new Logger('ErpNextKbConfig').warn(
      `${apiKey ? 'KB_ERPNEXT_API_SECRET' : 'KB_ERPNEXT_API_KEY'} is unset while its other half is set; ` +
        'the KB key pair is ignored',
    )
  }
  return null
}

function globalKeyPair(get: (key: string) => string | undefined): KeyPair | null {
  const kbBase = get('KB_ERPNEXT_BASE_URL')
  const apiKey = get('ERPNEXT_API_KEY')
  const apiSecret = get('ERPNEXT_API_SECRET')
  const origin = httpOrigin(get('ERPNEXT_BASE_URL'))
  if (!kbBase || !apiKey || !apiSecret || !origin || httpOrigin(kbBase) !== origin) {
    return null
  }
  return { apiKey, apiSecret }
}

export class ErpNextArticleSourceReader implements SourceReader {
  private committedFingerprint: string | null = null
  private readonly client: FrappeRestClient
  private readonly baseUrl: string
  private readonly lang?: ContractLang

  constructor(config: ErpNextKbConfig, client?: FrappeRestClient) {
    this.baseUrl = config.baseUrl
    this.lang = config.lang
    this.client =
      client ??
      new HttpFrappeRestClient(
        config.baseUrl,
        erpnextAuthHeader({ apiKey: config.apiKey, apiSecret: config.apiSecret }),
      )
  }

  sources(): KbSource[] {
    return ['erpnext']
  }

  // Same ERPNext and the same language: the committed fingerprint still describes what the index
  // holds. Rotated API credentials alone do not change that.
  adoptState(previous: SourceReader): void {
    if (
      previous instanceof ErpNextArticleSourceReader &&
      previous.baseUrl === this.baseUrl &&
      previous.lang === this.lang
    ) {
      this.committedFingerprint = previous.committedFingerprint
    }
  }

  async pull(): Promise<Pull> {
    const articles = await this.client.listDocs(HD_ARTICLE, { status: 'Published' })
    const fingerprint = fingerprintOf(articles)
    if (fingerprint === this.committedFingerprint) {
      return { mode: 'unchanged', changes: iterate([]), commit: () => {} }
    }
    const commit = (): void => {
      this.committedFingerprint = fingerprint
    }
    // Resolve each article's category id to its display name so the browse tree can group articles
    // into category folders. Helpdesk categories are flat (no parent), so this is a single folder
    // level. Best-effort: if the lookup fails or an article has no category, it falls back to the
    // source root. (Category renames refresh with the next article change, not on their own.)
    const categories = await this.categoryNames()
    const docs: SourceChange[] = articles.map((a) => this.toDocument(a, categories))
    return { mode: 'full', changes: iterate(docs), commit }
  }

  private async categoryNames(): Promise<Map<string, string>> {
    const names = new Map<string, string>()
    try {
      for (const c of await this.client.listDocs(HD_ARTICLE_CATEGORY, {})) {
        const id = str(c.name)
        if (id) {
          names.set(id, str(c.category_name) || id)
        }
      }
    } catch {
      // Categories are non-essential chrome; a failure just means a flat (un-foldered) ERPNext tree.
    }
    return names
  }

  private toDocument(a: FrappeDoc, categories: Map<string, string>): SourceDocument {
    const name = str(a.name)
    const title = str(a.title) || name
    const folder = categories.get(str(a.category))
    // Profiled on the CONVERTED markdown rather than on the article's HTML: tag names and attributes
    // are English in every article, and a profile that read them would answer English for the whole
    // helpdesk.
    const markdown = htmlToMarkdown(str(a.content))
    return {
      id: `erpnext:${name}`,
      source: 'erpnext',
      url: `${this.baseUrl}/app/hd-article/${encodeURIComponent(name)}`,
      title: sameTitle(title),
      // Per article, off the article's own text (developer ruling 4 of 2026-09-17 on finding 39).
      // The hardcoded 'en' this replaces was a claim about a customer-facing helpdesk nobody had
      // read, in a deployment whose other corpus measured 252 German pages out of 273.
      sourceLang: resolveSourceLang(markdown, this.lang, UNPROFILABLE_LANG),
      markdown,
      sourceLastModified: toIso(str(a.modified)),
      path: folder ? [folder] : [],
    }
  }
}

// Cheap unchanged-detector: the sorted (name, modified) pairs hashed. A new/changed/removed article
// changes the digest, so an unchanged round is detected without building or embedding any document.
function fingerprintOf(articles: FrappeDoc[]): string {
  const pairs = articles.map((a) => `${str(a.name)}|${str(a.modified)}`).sort(byCodeUnit)
  return contentHash(pairs.join('\n'))
}

// A Frappe field as text: strings as they are, numbers (an autoincrement `name`) and booleans
// printed, anything else (null, a nested object Frappe never sends for these fields) empty.
function str(v: unknown): string {
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v)
  return ''
}

// Frappe `modified` is "YYYY-MM-DD HH:MM:SS.ffffff" in the site timezone; normalise to ISO for the
// index's `asOf` ordering, falling back to the raw string if it isn't parseable.
function toIso(raw: string): string {
  if (!raw) {
    return new Date().toISOString()
  }
  const d = new Date(raw)
  return Number.isNaN(d.getTime()) ? raw : d.toISOString()
}
