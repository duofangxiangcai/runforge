import { describe, expect, it } from 'vitest'
import type { SourceKind } from './contract'

// SourceKind is relaxed (design 2026-07-15 §6) to admit a registered plugin-KB's own source id
// alongside the builtin literals, without re-listing the union at every consumer.
describe('SourceKind', () => {
  it('accepts builtin sources and a dynamic plugin-KB id', () => {
    const builtin: SourceKind = 'gitlab'
    const dynamic: SourceKind = 'pk'
    expect([builtin, dynamic]).toEqual(['gitlab', 'pk'])
  })
})
