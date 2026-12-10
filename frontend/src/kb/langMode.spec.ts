import { describe, expect, it } from 'vitest'
import { columnsFor } from './langMode'

describe('langMode column selection (multi-select)', () => {
  it('always includes the source language even when deselected', () => {
    expect(columnsFor([], 'en')).toEqual(['en'])
    expect(columnsFor(['en'], 'en')).toEqual(['en'])
  })

  it('renders selected extra languages in canonical DE→EN→ZH order', () => {
    expect(columnsFor(['zh'], 'en')).toEqual(['en', 'zh'])
    expect(columnsFor(['zh', 'de'], 'en')).toEqual(['de', 'en', 'zh'])
    expect(columnsFor(['en', 'zh'], 'de')).toEqual(['de', 'en', 'zh'])
  })
})
