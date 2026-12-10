import { describe, expect, it } from 'vitest'
import dependencyScan from './dependencyScan'

function flatten(tree: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(tree).flatMap(([k, v]) =>
    typeof v === 'object' && v !== null
      ? flatten(v as Record<string, unknown>, `${prefix}${k}.`)
      : [`${prefix}${k}`],
  )
}

type Messages = { dependencyScan: Record<string, string> }

describe('dependencyScan locales', () => {
  it('has the same keys in en, de and zh', () => {
    const en = flatten(dependencyScan.en).sort()
    expect(flatten(dependencyScan.de).sort()).toEqual(en)
    expect(flatten(dependencyScan.zh).sort()).toEqual(en)
  })

  // WCAG 2.5.3 (label in name): the "tick its dependants" button names its repository for a
  // screen reader, and its accessible name starts with the text it shows.
  it('starts the accessible name of the dependants button with its visible text', () => {
    for (const locale of ['en', 'de', 'zh'] as const) {
      const m = (dependencyScan[locale] as Messages).dependencyScan
      expect(m.tickDependantsOf.startsWith(m.tickDependants)).toBe(true)
      expect(m.tickDependantsOf).toContain('{repo}')
    }
  })
})
