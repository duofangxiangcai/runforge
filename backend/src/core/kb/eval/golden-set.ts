import golden from './golden-set.json'

export type GoldenCategory = 'on-topic' | 'exact-term' | 'off-topic'
export type GoldenLang = 'en' | 'de' | 'zh'

export interface GoldenCase {
  id: string
  query: string
  lang: GoldenLang
  category: GoldenCategory
  relevantDocIds: string[]
}

// Validate an arbitrary set of cases — exported so the throw-branches are unit-testable with
// hand-built malformed fixtures (the shipped golden-set.json must never contain any).
export function validateGoldenSet(cases: GoldenCase[]): GoldenCase[] {
  const ids = new Set<string>()
  for (const c of cases) {
    if (!c.id || ids.has(c.id)) throw new Error(`golden-set: missing/duplicate id: ${c.id}`)
    ids.add(c.id)
    if (!c.query?.trim()) throw new Error(`golden-set: empty query in ${c.id}`)
    if (!['en', 'de', 'zh'].includes(c.lang)) throw new Error(`golden-set: bad lang in ${c.id}`)
    if (!['on-topic', 'exact-term', 'off-topic'].includes(c.category))
      throw new Error(`golden-set: bad category in ${c.id}`)
    if (c.category === 'off-topic' && c.relevantDocIds.length !== 0)
      throw new Error(`golden-set: off-topic ${c.id} must have empty relevantDocIds`)
    if (c.category !== 'off-topic' && c.relevantDocIds.length === 0)
      throw new Error(`golden-set: ${c.category} ${c.id} needs >=1 relevantDocId`)
  }
  return cases
}

// Validate the JSON shape at load so a typo can't silently skew metrics. (Existence of each
// relevantDocId in the live corpus is checked at run time by the runner, not here — this stays pure.)
export function loadGoldenSet(): GoldenCase[] {
  return validateGoldenSet(golden as GoldenCase[])
}
