import { LAYERS, RECORD_OWING_LAYERS, RULE_LAYERS, type Layer } from './write-shapes'
import { stripTrailingSlashes } from '../../util/trailing-slash'

// Which layer a wiki page belongs to (WP-39.6, D2's input). `docs/knowledge-layers.md` is the
// accepted layer architecture: L1 is one global memory page in the general wiki, L2 is one memory
// page in a project's own wiki, L3 are the guideline pages, and L5 is the residue, which is
// everything else. What that file does NOT give is a single path, so the mapping from a page to a
// layer had to be decided here.
//
// **The assumption this file makes, stated because it is open to review: the layer is DERIVED FROM
// THE PAGE PATH**, by the explicit rule table below, whose longest matching prefix wins rather than
// whose first row does (see `layerOf`), with L5 as the declared default. The
// alternative was to read the layer out of the page's own front matter, and it is rejected on
// purpose: a page that declares its own layer can declare itself out of the forced human
// confirmation of `UC-KNOW-12`, which is forced for every change to L1, L2 or L3 because "these are
// rules and not facts" (`know-knowledge-and-context-architecture.md:313-314`). A draft is written by
// an agent free in a workspace (plan 5.1 point 5), so the one line the agent must not be able to
// write is the line that decides whether a person has to look. A path is not much harder to fake,
// but faking it means writing to a different page, which is a change the classifier sees.
//
// What a path cannot see is a rule written on an L5 path: a coding rule as a top-level page is L5
// here and goes out unforced. Whether a sentence is a rule is a reading question, so that case is
// the doc-review agent's lane "where a rule sits" (`docs/review/review-prompt.ts`), not this table's.
//
// The table is data, not code: `KB_WRITE_LAYER_RULES` overrides it, in the shape
// `wiki:prefix=layer` comma separated (see `parseLayerRules`). A wiki gaining a second memory page
// or a second guideline root is then configuration rather than a release.
//
// Two things this file deliberately does not do:
//   - It does not resolve `..` segments. A wiki page path comes out of a git tree, where no such
//     segment can occur, and inventing a resolution here would be a second normalization for the
//     classifier to disagree with. A path that did carry one would answer L5, which is the
//     under-classifying direction, so it is named here rather than left to be discovered.
//   - It does not glob or match a regular expression. An operator writing a rule table has to be
//     able to read it back, and a prefix is the whole of what the layer architecture needs.
export const GENERAL_WIKI = 'general-wiki'

// The wiki a rule writes when it applies to every wiki. Not exported: a caller does not build rules
// by hand, it either uses the default table or parses one.
const ANY_WIKI = '*'

// The variable the table is read from, held here so the parse error can name it. The parse takes the
// raw value rather than a `ConfigService`, which keeps this module pure and testable.
const LAYER_RULES_ENV = 'KB_WRITE_LAYER_RULES'

// The layer of a page no rule claims. L5 is the residue by definition (`docs/knowledge-layers.md`),
// and it is the only layer whose addition "stays the call of the caller"
// (`know-knowledge-and-context-architecture.md:315`), so the default is also the only layer that is
// safe to reach by accident. It is declared rather than implied because it is the fallback: every
// page the table does not describe lands here.
const DEFAULT_LAYER: Layer = 'L5'

// Every value of `Layer`, for the parse to validate against. `write-shapes` declares it, so this
// module neither spells the union out a second time nor derives it from the two subsets, which
// would silently miss a layer that belongs to neither.
const KNOWN_LAYERS: readonly Layer[] = LAYERS

// One row of the table. `wiki` is a wiki name or `'*'` for any wiki; `pathPrefix` is a page path or a
// directory prefix within that wiki.
export interface LayerRule {
  wiki: string
  pathPrefix: string
  layer: Layer
}

// The table `docs/knowledge-layers.md` implies, written out. `memory.md` is the memory page of a
// wiki, and which layer that page is depends only on which wiki it sits in: the general wiki holds
// L1, every other wiki holds the L2 of its own project. `guidelines/` is the guideline tree, and it
// is L3 in either kind of wiki, because the split between a general rule and a project rule is the
// wiki and not the layer.
export const DEFAULT_LAYER_RULES: readonly LayerRule[] = [
  { wiki: GENERAL_WIKI, pathPrefix: 'memory.md', layer: 'L1' },
  { wiki: ANY_WIKI, pathPrefix: 'memory.md', layer: 'L2' },
  { wiki: ANY_WIKI, pathPrefix: 'guidelines/', layer: 'L3' },
]

// The layer of one page. Pure, and total: every page has a layer, and an unclaimed one has
// `DEFAULT_LAYER`.
//
// **The most specific match wins, measured by the length of the matching prefix**, so the order the
// table is written in does not decide the answer. On an equal prefix length a rule naming a concrete
// wiki beats one naming `'*'`, which is what makes the L1 row above override the L2 row for the
// general wiki without either of them having to know about the other. On a complete tie, same length
// and same kind of wiki, the earlier row stands, so appending a row to a table never silently
// changes what an existing row answers.
export function layerOf(
  wiki: string,
  path: string,
  rules: readonly LayerRule[] = DEFAULT_LAYER_RULES,
): Layer {
  const page = normalizePath(path)
  let best: LayerRule | undefined
  let bestScore = -1
  for (const rule of rules) {
    if (!matchesPage(rule, wiki, page)) {
      continue
    }
    const score = specificity(rule)
    // Strictly greater, which is what keeps the earlier row on a complete tie.
    if (score > bestScore) {
      best = rule
      bestScore = score
    }
  }
  return best ? best.layer : DEFAULT_LAYER
}

// True for exactly the layers whose change is forced to a human confirmation (`UC-KNOW-12`). Reads
// `RULE_LAYERS` from the shape file rather than repeating the three names, because the forced classes
// are the load-bearing part of this package (plan section 9) and two lists would be two rules.
export function isRuleLayer(layer: Layer): boolean {
  return (RULE_LAYERS as readonly string[]).includes(layer)
}

// True for exactly the layers that owe a code-path record: "Every write path to L2, L3 and L5 owes
// that record" (`know-knowledge-and-context-architecture.md:646-648`). L1 is absent, which is a
// reading of that list and not an inference (plan decision 5). Note that this set is NOT the
// complement of `isRuleLayer`: L1 is forced and owes no record, L5 owes a record and is not forced.
export function owesCodePathRecord(layer: Layer): boolean {
  return (RECORD_OWING_LAYERS as readonly string[]).includes(layer)
}

// Thrown by `parseLayerRules`, and its own type so a boot failure over the rule table is not read as
// a generic configuration slip. It names the offending entry, because that entry is the only thing
// the person fixing it can act on.
export class LayerRuleSyntaxError extends Error {}

// Reads `KB_WRITE_LAYER_RULES`: `wiki:prefix=layer`, comma separated, for example
// `general-wiki:memory.md=L1,*:guidelines/=L3`.
//
// Absent or blank returns null rather than an empty table, and the caller then uses
// `DEFAULT_LAYER_RULES`. The distinction matters: an empty table answers L5 for every page, rule
// pages included, and would take every L1, L2 and L3 change past the forced confirmation of
// `UC-KNOW-12`. So null means "nothing was configured" and an empty result is refused.
//
// **A malformed entry throws rather than being dropped**, for the same reason: a dropped rule turns
// a rule page into L5 silently, and nobody reading the store afterwards can tell that a rule was
// meant to be there. A blank entry between two commas is not a dropped rule and is skipped, since a
// trailing comma loses nothing.
export function parseLayerRules(raw: string | undefined): LayerRule[] | null {
  if (!raw || raw.trim() === '') {
    return null
  }
  const rules: LayerRule[] = []
  for (const entry of raw.split(',')) {
    if (entry.trim() === '') {
      continue
    }
    rules.push(parseEntry(entry))
  }
  if (rules.length === 0) {
    throw new LayerRuleSyntaxError(
      `${LAYER_RULES_ENV}: "${raw}" was written but declares no rule. An empty table answers ` +
        `${DEFAULT_LAYER} for every page, rule pages included, so it is refused rather than obeyed.`,
    )
  }
  return rules
}

// The wiki is taken up to the FIRST colon and the layer after the LAST equals sign, so a page path
// carrying either character stays part of the prefix instead of splitting the entry in a way the
// author did not write.
function parseEntry(entry: string): LayerRule {
  const colon = entry.indexOf(':')
  if (colon < 0) {
    throw refuse(entry, 'it has no ":" and therefore names no wiki')
  }
  const wiki = entry.slice(0, colon).trim()
  const rest = entry.slice(colon + 1)
  const equals = rest.lastIndexOf('=')
  if (equals < 0) {
    throw refuse(entry, 'it has no "=" and therefore names no layer')
  }
  const pathPrefix = rest.slice(0, equals).trim()
  const layer = rest.slice(equals + 1).trim()
  if (wiki === '') {
    throw refuse(entry, `its wiki is empty; write "${ANY_WIKI}" to mean any wiki`)
  }
  if (pathPrefix === '') {
    throw refuse(entry, 'its path prefix is empty, which would claim every page of the wiki')
  }
  // Validated against the union, never cast: a layer that is one of these to `tsc` and none of them
  // at runtime would put a whole guideline tree in a layer no check answers for.
  if (!(KNOWN_LAYERS as readonly string[]).includes(layer)) {
    throw refuse(entry, `"${layer}" is not one of ${KNOWN_LAYERS.join(' | ')}`)
  }
  return { wiki, pathPrefix, layer: layer as Layer }
}

function refuse(entry: string, why: string): LayerRuleSyntaxError {
  return new LayerRuleSyntaxError(
    `${LAYER_RULES_ENV}: cannot read the entry "${entry.trim()}" because ${why}. Expected ` +
      `"wiki:prefix=layer" per entry, comma separated.`,
  )
}

// A rule matches when its wiki matches and the page is the prefix itself or sits under it. The
// second half is a SEGMENT comparison and not a string prefix: `memory.md.bak` is not the memory
// page and `guidelinesX/a.md` is not in the guideline tree, and either of them answering L1 or L3
// would force a confirmation on a page nobody governs.
function matchesPage(rule: LayerRule, wiki: string, page: string): boolean {
  if (rule.wiki !== ANY_WIKI && rule.wiki !== wiki) {
    return false
  }
  const prefix = normalizePrefix(rule.pathPrefix)
  return page === prefix || page.startsWith(`${prefix}/`)
}

// The prefix length decides, and the concrete wiki is only the tie-break, hence the doubling: a
// longer prefix wins even against a concrete wiki, and the odd bit can never add up to a longer one.
function specificity(rule: LayerRule): number {
  return normalizePrefix(rule.pathPrefix).length * 2 + (rule.wiki === ANY_WIKI ? 0 : 1)
}

// Comparison happens on forward slashes and is case sensitive, which is what a git tree is. The
// backslash is folded into a separator rather than left as an ordinary character: a page path that
// reached us Windows-shaped would otherwise miss the `guidelines/` rule and answer L5, and that is
// the direction that loses the forced confirmation. A leading `./` or `/` is dropped, repeatedly, so
// the same page written three ways is one page.
function normalizePath(path: string): string {
  let page = path.replaceAll('\\', '/')
  while (page.startsWith('./') || page.startsWith('/')) {
    page = page.slice(page.startsWith('./') ? 2 : 1)
  }
  return page
}

// A trailing slash on a prefix is a spelling of the same rule, so `guidelines/` and `guidelines`
// match the same pages and score the same. Without the strip, `guidelines/` would have to match
// `guidelines//a.md` to work at all.
function normalizePrefix(prefix: string): string {
  return stripTrailingSlashes(normalizePath(prefix))
}
