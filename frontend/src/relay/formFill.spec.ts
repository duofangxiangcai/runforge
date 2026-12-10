import { describe, expect, it } from 'vitest'
import { suggestFields } from './formFill'

describe('AI form-fill — deterministic suggestions', () => {
  it('returns nothing for an empty brief (never fabricates a ticket)', () => {
    expect(suggestFields('   ')).toEqual({})
  })

  it('infers type from keywords', () => {
    expect(suggestFields('Fix the crash in the billing run').ticketType).toBe('Bug')
    expect(suggestFields('Question about the rounding rule').ticketType).toBe('Question')
    expect(suggestFields('Write the spec for retries').ticketType).toBe('Spec')
    expect(suggestFields('Add SEPA export').ticketType).toBe('Feature')
  })

  // `\b` is ASCII-only: a boundary never sits between two Chinese characters or after a final `?`,
  // so these keywords used to be unmatchable and every such brief came back as a Feature.
  it('infers type from Chinese keywords and a trailing question mark', () => {
    expect(suggestFields('这是一个错误').ticketType).toBe('Bug')
    expect(suggestFields('需要澄清导出规则').ticketType).toBe('Question')
    expect(suggestFields('导出接口规格').ticketType).toBe('Spec')
    expect(suggestFields('Which rounding rule applies?').ticketType).toBe('Question')
    expect(suggestFields('Needs clarification on rounding').ticketType).toBe('Question')
  })

  it('infers direction, defaulting to DE→CN', () => {
    expect(suggestFields('Add SEPA export').direction).toBe('DE→CN')
    expect(suggestFields('From CN team: please review the API').direction).toBe('CN→DE')
  })

  it('produces a trilingual title from the brief', () => {
    const s = suggestFields('Add SEPA mandate export to billing')
    expect(s.title?.en).toBe('Add SEPA mandate export to billing')
    expect(s.title?.de).toContain('Funktion')
    expect(s.title?.zh).toContain('功能')
  })

  it('caps the title and stops at the first sentence', () => {
    const s = suggestFields('Short title. Then a long explanation that should be dropped entirely.')
    expect(s.title?.en).toBe('Short title')
  })

  it('stops a Chinese brief at its first full stop', () => {
    expect(suggestFields('导出失败。后面是很长的说明').title?.en).toBe('导出失败')
  })
})
