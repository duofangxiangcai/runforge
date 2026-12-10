import { describe, expect, it } from 'vitest'
import projects from './projects'

function flatten(tree: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(tree).flatMap(([k, v]) =>
    typeof v === 'object' && v !== null
      ? flatten(v as Record<string, unknown>, `${prefix}${k}.`)
      : [`${prefix}${k}`],
  )
}

type Messages = { projects: { set: Record<string, string> } }

describe('projects locales', () => {
  it('has the same keys in en, de and zh', () => {
    const en = flatten(projects.en).sort()
    expect(flatten(projects.de).sort()).toEqual(en)
    expect(flatten(projects.zh).sort()).toEqual(en)
  })

  // WCAG 2.5.3 (label in name): a group's "Add all" names its namespace for a screen reader, and
  // its accessible name starts with the text it shows.
  it('starts the accessible name of a group\'s "Add all" with its visible text', () => {
    for (const locale of ['en', 'de', 'zh'] as const) {
      const set = (projects[locale] as Messages).projects.set
      expect(set.addAllOf.startsWith(set.addAll)).toBe(true)
      expect(set.addAllOf).toContain('{namespace}')
    }
  })
})
