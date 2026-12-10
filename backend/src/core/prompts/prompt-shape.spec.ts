import { PromptNotFoundError, resolvePrompt } from './prompt-shape'
import type { Prompt } from './prompt-shape'

// The one piece of real logic in the service: keyed lookup by (entry_point, locale) with a
// deterministic `en` fallback (DESIGN-0023 §Lookup flow). Pure — exercised without DB or cache.
describe('resolvePrompt (entry_point + locale → en fallback)', () => {
  const rows: Prompt[] = [
    {
      entryPoint: 'commit',
      locale: 'en',
      content: 'EN commit prompt',
      updatedAt: '2026-06-01T00:00:00Z',
      updatedBy: 'team',
      source: 'db',
    },
    {
      entryPoint: 'commit',
      locale: 'de',
      content: 'DE commit prompt',
      updatedAt: '2026-06-01T00:00:00Z',
      updatedBy: 'team',
      source: 'db',
    },
  ]

  it('returns the requested locale directly when present (no fallback)', () => {
    const resolved = resolvePrompt(rows, 'commit', 'de')
    expect(resolved.content).toBe('DE commit prompt')
    expect(resolved.locale).toBe('de')
    expect(resolved.requestedLocale).toBe('de')
    expect(resolved.fellBack).toBe(false)
  })

  it('falls back to en when the requested locale is absent, flagging fellBack', () => {
    const resolved = resolvePrompt(rows, 'commit', 'zh')
    expect(resolved.content).toBe('EN commit prompt')
    expect(resolved.locale).toBe('en')
    expect(resolved.requestedLocale).toBe('zh')
    expect(resolved.fellBack).toBe(true)
  })

  it('carries provenance through (source + updatedAt)', () => {
    const resolved = resolvePrompt(rows, 'commit', 'en')
    expect(resolved.source).toBe('db')
    expect(resolved.updatedAt).toBe('2026-06-01T00:00:00Z')
  })

  it('throws a clear PromptNotFoundError when neither the locale nor en exists', () => {
    expect(() => resolvePrompt(rows, 'unknown-entry', 'en')).toThrow(PromptNotFoundError)
    expect(() => resolvePrompt(rows, 'unknown-entry', 'en')).toThrow(/unknown-entry/)
  })

  it('treats a missing en as not-found even when a non-en row exists (maintenance gap)', () => {
    const deOnly: Prompt[] = [{ ...rows[1] }]
    expect(() => resolvePrompt(deOnly, 'commit', 'zh')).toThrow(PromptNotFoundError)
  })
})
