import { describe, expect, it } from 'vitest'
import diagnostics from './diagnostics'

function flatten(tree: Record<string, unknown>, prefix = ''): [string, unknown][] {
  return Object.entries(tree).flatMap(([k, v]) =>
    typeof v === 'object' && v !== null
      ? flatten(v as Record<string, unknown>, `${prefix}${k}.`)
      : [[`${prefix}${k}`, v] as [string, unknown]],
  )
}

describe('diagnostics locales', () => {
  it('has the same keys in en, de and zh, none empty', () => {
    const en = flatten(diagnostics.en)
    const keys = en.map(([k]) => k).sort()
    for (const tree of [diagnostics.en, diagnostics.de, diagnostics.zh]) {
      const entries = flatten(tree)
      expect(entries.map(([k]) => k).sort()).toEqual(keys)
      expect(entries.filter(([, v]) => typeof v !== 'string' || v === '')).toEqual([])
    }
  })
})
