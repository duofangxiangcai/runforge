import { describe, expect, it } from 'vitest'
import tickets from './tickets'

// The labels and messages the ticket pages share: the source, status and type names, the draft
// translation and the reasons a picked file is refused. A missing locale shows a raw key to whichever
// side reads that language, so parity is the test.
describe('tickets i18n (shared labels)', () => {
  it('has every key in all three locales', () => {
    const en = Object.keys(tickets.en.tickets as Record<string, string>)
    expect(en.length).toBeGreaterThan(0)
    for (const lang of ['de', 'zh'] as const) {
      const t = tickets[lang].tickets as Record<string, string>
      expect(Object.keys(t).sort(), lang).toEqual([...en].sort())
      for (const key of en) expect(t[key], `${lang}.tickets.${key}`).toBeTruthy()
    }
  })

  // The limits are policy, not prose: they live in `attachments.ts` and are interpolated. A locale that
  // hardcodes "10 MB" silently lies the day the limit changes.
  it('interpolates the limits rather than hardcoding them', () => {
    for (const lang of ['en', 'de', 'zh'] as const) {
      const t = tickets[lang].tickets as Record<string, string>
      expect(t.attachmentTooLarge).toContain('{limit}')
      expect(t.attachmentTooMany).toContain('{limit}')
      expect(t.attachmentBlockedType).toContain('{ext}')
    }
  })
})
