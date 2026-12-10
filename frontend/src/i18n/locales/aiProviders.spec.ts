import { describe, expect, it } from 'vitest'
import purposes from '../../../../backend/src/core/ai-provider/purposes.ts?raw'
import aiProviders from './aiProviders'

function flatten(tree: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(tree).flatMap(([k, v]) =>
    typeof v === 'object' && v !== null
      ? flatten(v as Record<string, unknown>, `${prefix}${k}.`)
      : [`${prefix}${k}`],
  )
}

// The Routes tab shows one row per purpose of backend/src/core/ai-provider/purposes.ts, labelled by
// `aiProviders.ai.purpose.<id>`; `provider-test` is pinned per call and never gets a row
// (GatewayService.routeTable).
const shownPurposes = [...purposes.matchAll(/^\s+(?:batch|interactive)\('([^']+)'/gm)]
  .map(([, id]) => id)
  .filter((id) => id !== 'provider-test')

describe('aiProviders locales', () => {
  it('has the same keys in en, de and zh', () => {
    const en = flatten(aiProviders.en).sort()
    expect(flatten(aiProviders.de).sort()).toEqual(en)
    expect(flatten(aiProviders.zh).sort()).toEqual(en)
  })

  it('labels every purpose the Routes tab shows', () => {
    expect(shownPurposes.length).toBeGreaterThan(30)
    const en = flatten(aiProviders.en)
    const missing = shownPurposes.filter((id) => !en.includes(`aiProviders.ai.purpose.${id}`))
    expect(missing).toEqual([])
  })
})
