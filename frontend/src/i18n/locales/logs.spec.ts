import { describe, expect, it } from 'vitest'
import logs from './logs'

function flatten(tree: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(tree).flatMap(([k, v]) =>
    typeof v === 'object' && v !== null
      ? flatten(v as Record<string, unknown>, `${prefix}${k}.`)
      : [`${prefix}${k}`],
  )
}

describe('logs locales', () => {
  it('has the same keys in en, de and zh', () => {
    const en = flatten(logs.en).sort()
    expect(flatten(logs.de).sort()).toEqual(en)
    expect(flatten(logs.zh).sort()).toEqual(en)
  })
})
