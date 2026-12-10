// Which guideline pages a declared intent draws, per project.
//
// `UC-KNOW-32`: "A guideline that governs HOW the work is done does not match the TOPIC of the
// task, so topic-based retrieval misses it — the intent is the second retrieval key that closes
// that gap." This table is that key's other half.
//
// The shape follows `core/kb/write/layer.ts`, deliberately: a default table in code, overridden by
// one environment variable, both of them data an operator can read back. The alternatives were
// weighed in the design record and both lost — a page declaring its own applicability is the
// construction `layer.ts` already rejects, because an agent free in a workspace could then serve
// itself a guideline or withhold one; an index page in the wiki adds a read to every intent call
// and makes the page's own layer and confirmation class a new question.

import { GENERAL_WIKI } from '../core/kb/write/layer'
import { VOCABULARY } from './intent-vocabulary'

/** The wiki of the session's own project, wherever a route does not name a specific one. */
export const PROJECT_WIKI = '*'

export interface GuidelineRoute {
  intent: string
  /** A wiki name, or `PROJECT_WIKI` for the session's own. */
  wiki: string
  page: string
}

// The variable the table is read from, named here so a parse error can name it.
const ROUTES_ENV = 'SESSION_GUIDELINE_ROUTES'

/**
 * The default table: for every intent, the page of that name in the general wiki and in the
 * project's own.
 *
 * **A convention rather than a list of page names**, because no wiki is ingested yet and a list
 * would be a guess about pages nobody has written. `guidelines/` is where a guideline page lives
 * (`layer.ts` classifies that prefix as L3), and naming the page after the intent is the smallest
 * rule that needs nothing else to be true. A deployment whose pages are named otherwise sets
 * `SESSION_GUIDELINE_ROUTES` and the table follows.
 *
 * Both wikis on purpose: `UC-KNOW-32` asks that "the same intent in a second project returns the
 * bundle of that project", and a project page that is absent is simply absent — a project owes no
 * override.
 */
export const DEFAULT_GUIDELINE_ROUTES: readonly GuidelineRoute[] = VOCABULARY.flatMap((intent) => [
  { intent, wiki: GENERAL_WIKI, page: `guidelines/${intent}.md` },
  { intent, wiki: PROJECT_WIKI, page: `guidelines/${intent}.md` },
])

/**
 * Parse an override, in the shape `intent=wiki:page` separated by commas:
 *
 *     implementing=general-wiki:guidelines/coding-style.md,implementing=*:guidelines/house.md
 *
 * Throws on a malformed entry rather than skipping it. A skipped route is a guideline that silently
 * never reaches a session, which is the failure this whole package exists to prevent; a refused
 * boot names the variable and the entry.
 */
export function parseGuidelineRoutes(raw: string | undefined): readonly GuidelineRoute[] {
  if (raw === undefined || raw.trim() === '') return DEFAULT_GUIDELINE_ROUTES

  return raw.split(',').map((entry) => {
    const trimmed = entry.trim()
    const equals = trimmed.indexOf('=')
    const colon = trimmed.indexOf(':', equals + 1)
    if (equals === -1 || colon === -1) {
      throw new Error(`${ROUTES_ENV}: "${trimmed}" is not <intent>=<wiki>:<page>`)
    }
    const intent = trimmed.slice(0, equals).trim()
    const wiki = trimmed.slice(equals + 1, colon).trim()
    const page = trimmed.slice(colon + 1).trim()
    if (intent === '' || wiki === '' || page === '') {
      throw new Error(`${ROUTES_ENV}: "${trimmed}" is not <intent>=<wiki>:<page>`)
    }
    if (!VOCABULARY.includes(intent)) {
      throw new Error(`${ROUTES_ENV}: "${intent}" is not an intent (${VOCABULARY.join(', ')})`)
    }
    return { intent, wiki, page }
  })
}

/**
 * The pages one intent draws in one project, in table order and without duplicates.
 *
 * An unknown intent draws nothing. It never reaches here in production — the route is refused
 * before it routes — but answering `[]` rather than throwing keeps this a pure table lookup.
 */
export function routeGuidelines(
  intent: string,
  project: string,
  routes: readonly GuidelineRoute[] = DEFAULT_GUIDELINE_ROUTES,
): readonly { wiki: string; page: string }[] {
  const seen = new Set<string>()
  const drawn: { wiki: string; page: string }[] = []
  for (const route of routes) {
    if (route.intent !== intent) continue
    const wiki = route.wiki === PROJECT_WIKI ? project : route.wiki
    const key = `${wiki}/${route.page}`
    if (seen.has(key)) continue
    seen.add(key)
    drawn.push({ wiki, page: route.page })
  }
  return drawn
}
