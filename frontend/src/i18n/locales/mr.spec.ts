import { describe, expect, it } from 'vitest'
import mr from './mr'

// The MR page's AI column shows the AI review state. Its wording must say what each value is: the
// AI reviewer having run is a review, `human` is authorship. Neither may read as a person's review.
describe('mr i18n', () => {
  const langs = ['en', 'de', 'zh'] as const
  const namespace = (lang: (typeof langs)[number]) => mr[lang].mr as Record<string, string>

  it('exposes the same keys in every locale', () => {
    const reference = Object.keys(namespace('en')).sort()
    for (const lang of langs) {
      expect(Object.keys(namespace(lang)).sort(), `${lang}.mr key set`).toEqual(reference)
    }
  })

  it('names the AI column filter as the AI review, not an AI contribution', () => {
    expect(namespace('en').filterAiPlaceholder).toBe('AI review')
    expect(namespace('de').filterAiPlaceholder).toBe('KI-Review')
  })

  it('labels the human value as authorship', () => {
    expect(namespace('en').aiHuman).toBe('Human-written')
    expect(namespace('de').aiHuman).toBe('Von Menschen geschrieben')
  })
})
