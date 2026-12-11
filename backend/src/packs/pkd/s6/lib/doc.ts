// The station-6 documentation change (`pkd.doc-change@1`) and its class decision, ported from the old
// core/docs/station6 (write-step, station6-shapes) and core/kb/write (forced-class, layer): a draft
// that removes information or touches a rule layer (L1–L3) needs a person's confirmation (F-230,
// UC-KNOW-12). Pure.
import type { CheckInput, JsonValue } from '../../../../visit/ph/sdk'
import { artifactBody, contentOf } from '../../../lib/plugin'

export const DOC_CHANGE = 'pkd.doc-change@1'
export const WIKI_PAGE = 'pkd.wiki-page@1'

export type Layer = 'L1' | 'L2' | 'L3' | 'L4' | 'L5'
const RULE_LAYERS: readonly Layer[] = ['L1', 'L2', 'L3']

export interface DocPage {
  // `<wiki project path>:<slug>`, the WikiPort's page address.
  page: string
  kind: 'added' | 'modified' | 'removed'
  // The whole new page content (empty for a removal): WikiPort.write takes the whole page.
  content: string
  // The page revision the draft was made against; null for a new page.
  base: string | null
  // Lines the draft deletes from the page; null = not measurable, which counts as a removal.
  removedLines: number | null
  addedLines: number
}

export interface DroppedCandidate {
  subject: string
  because: string
}

export interface DocChange {
  nothingToWrite: boolean
  pages: DocPage[]
  // UC-S6-9: candidates the agent's guideline gate excluded, so "nothing to document" is witnessed.
  dropped: DroppedCandidate[]
}

export interface WikiPageFact {
  page: string
  revision: string
  content: string
  class: Layer
}

export function docChangeOf(input: Pick<CheckInput, 'artifacts' | 'facts'>): DocChange | null {
  const b = artifactBody<DocChange>(input, DOC_CHANGE)
  return b && Array.isArray(b.pages) ? b : null
}

export function wikiPagesOf(facts: CheckInput['facts']): WikiPageFact[] | null {
  if (!facts.types().includes(WIKI_PAGE as never)) return null
  const f = contentOf<{ pages?: WikiPageFact[] }>(facts, WIKI_PAGE as never)
  return f && Array.isArray(f.pages) ? f.pages : null
}

// `wiki:slug` as the EXT WikiPort reads it; mirrors parsePage in edges/ext/ports/wiki/wiki.port.ts
// (a pack imports only the PH SDK, FF-10 PKD -> PH, so the two cannot share one module).
export function parsePage(page: string): { wiki: string; slug: string } | null {
  const i = page.indexOf(':')
  if (i <= 0 || i === page.length - 1) return null
  return { wiki: page.slice(0, i), slug: page.slice(i + 1) }
}

// ---------------- layers (old core/kb/write/layer.ts, default table)
interface LayerRule {
  wiki: string
  pathPrefix: string
  layer: Layer
}
const GENERAL_WIKI = 'general-wiki'
const DEFAULT_LAYER_RULES: readonly LayerRule[] = [
  { wiki: GENERAL_WIKI, pathPrefix: 'memory.md', layer: 'L1' },
  { wiki: '*', pathPrefix: 'memory.md', layer: 'L2' },
  { wiki: '*', pathPrefix: 'guidelines/', layer: 'L3' },
]
const normalize = (p: string): string => p.replace(/^\/+/, '').replace(/\/+$/, '')

/**
 * The layer of a page, from its address and never from its own front matter (a page could declare
 * itself out of the confirmation). The most specific matching rule wins; anything else is L5.
 */
export function layerOf(page: string): Layer {
  const at = parsePage(page)
  if (!at) return 'L5'
  const wiki = at.wiki.split('/').pop() ?? at.wiki
  const path = normalize(at.slug)
  // Wiki slugs carry no extension; the layer table is written in file paths.
  const file = path.endsWith('.md') ? path : `${path}.md`
  let best: LayerRule | undefined
  let score = -1
  for (const r of DEFAULT_LAYER_RULES) {
    if (r.wiki !== '*' && r.wiki !== wiki) continue
    const prefix = normalize(r.pathPrefix)
    if (file !== prefix && !file.startsWith(`${prefix}/`)) continue
    const s = prefix.length * 2 + (r.wiki === '*' ? 0 : 1)
    if (s > score) {
      best = r
      score = s
    }
  }
  return best ? best.layer : 'L5'
}

export const isRuleLayer = (l: Layer): boolean => RULE_LAYERS.includes(l)

/** Lines of `before` that `after` no longer carries (multiset), and lines `after` adds. */
export function lineDelta(before: string, after: string): { removed: number; added: number } {
  const count = new Map<string, number>()
  for (const l of before.split('\n')) count.set(l, (count.get(l) ?? 0) + 1)
  let added = 0
  for (const l of after.split('\n')) {
    const n = count.get(l) ?? 0
    if (n > 0) count.set(l, n - 1)
    else added++
  }
  let removed = 0
  for (const n of count.values()) removed += n
  return { removed, added }
}

export type ForcedReason =
  | { kind: 'removal'; page: string; removes: 'page' | 'text' }
  | { kind: 'rule-layer'; page: string; layer: Layer }

/**
 * Old `classifyDraft`: every page of the change is classified. A removal is forced (the ramifications
 * report is owed to a person first); any change to L1–L3 is forced (rules enter every future
 * session). Zero is the only removed-line count that is not a removal: a malformed or unknown count
 * falls on the forced side. The layer comes from the wiki's own class where the page exists.
 */
export function classify(
  change: DocChange,
  wiki: readonly WikiPageFact[] | null,
): { forced: boolean; reasons: ForcedReason[] } {
  const reasons: ForcedReason[] = []
  const seen = new Set<string>()
  const push = (r: ForcedReason) => {
    const key =
      r.kind === 'removal' ? `removal ${r.page} ${r.removes}` : `rule ${r.page} ${r.layer}`
    if (!seen.has(key)) {
      seen.add(key)
      reasons.push(r)
    }
  }
  for (const p of change.pages) {
    if (p.kind === 'removed' || p.removedLines !== 0)
      push({ kind: 'removal', page: p.page, removes: p.kind === 'removed' ? 'page' : 'text' })
    const layer = wiki?.find((w) => w.page === p.page)?.class ?? layerOf(p.page)
    if (isRuleLayer(layer)) push({ kind: 'rule-layer', page: p.page, layer })
  }
  return { forced: reasons.length > 0, reasons }
}

export const asJson = <T>(v: T): JsonValue => v as unknown as JsonValue
