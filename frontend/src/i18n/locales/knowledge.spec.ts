import { describe, expect, it } from 'vitest'
import knowledge from './knowledge'
import { DEGRADED_REASONS, degradedDescriptionKey } from '@/kb/degraded'

const LOCALES = ['en', 'de', 'zh'] as const

// Route B (design 2026-07-15 §8) adds the plugin-KB dropdown + CLI-mode toggle strings. The dropdown's
// "no scope" default reuses the pre-existing `allSources` key. All must exist in every locale.
describe('knowledge i18n (route B strings)', () => {
  it('has plugin-KB dropdown + CLI mode strings in all three locales', () => {
    for (const lang of ['en', 'de', 'zh'] as const) {
      const k = knowledge[lang].knowledge as Record<string, string>
      expect(k.pluginKbSelect).toBeTruthy()
      expect(k.cliMode).toBeTruthy()
      expect(k.cliModeHint).toBeTruthy()
      expect(k.allSources).toBeTruthy()
    }
  })
})

// Task 10 adds the admin-only code-search switch's copy. `Messages = Record<string, unknown>`
// (i18n/types.ts) gives vue-tsc no compile-time guarantee that all three locales carry the same
// keys — a locale missing one, or a typo, passes type-checking clean. This is the same "keys must
// exist in every locale" guard the Route-B block above already runs for its own strings.
describe('knowledge i18n (code-search switch)', () => {
  it('has the code-search switch strings in all three locales', () => {
    for (const lang of LOCALES) {
      const k = knowledge[lang].knowledge as Record<string, string>
      expect(k.codeSearch).toBeTruthy()
      expect(k.codeSearchHint).toBeTruthy()
      // The explanation that replaces the hint above when CLI mode disables the switch. It is a
      // different sentence from `codeSearchHint`; if one language is missing its version, users of
      // that language see a greyed-out switch with no explanation.
      expect(k.codeSearchCliModeHint).toBeTruthy()
      expect(k.codeSearchCliModeHint).not.toBe(k.codeSearchHint)
      expect(k.codeSearching).toBeTruthy()
    }
  })
})

// `kb.error` reaching a human (§4.5 of the handoff). A failed request is a DIFFERENT statement from a
// degraded one — degraded qualifies a result that exists, this one says no search happened — so it gets
// its own strings rather than reusing the caveat's, and they must be real prose in all three locales
// for the same reason: a warning two thirds of the team cannot read is not a warning.
describe('knowledge i18n (failed-request alert)', () => {
  it('has a headline and a hint in every locale', () => {
    for (const lang of LOCALES) {
      const k = knowledge[lang].knowledge as Record<string, string>
      expect(k.requestFailedTitle).toBeTruthy()
      expect(k.requestFailedHint).toBeTruthy()
      // Not the same sentence as the degraded caveat: if these ever collapse into one string, the UI
      // would tell a user their result is incomplete when in fact there is no result at all.
      expect(k.requestFailedTitle).not.toBe(k.degradedTitle)
    }
  })
})

// The degraded-retrieval caveat (design 2026-08-04 §6.1). A caveat only a German reader can act on is
// a caveat two thirds of this team cannot act on, so every reason must be real prose in all three.
describe('knowledge i18n (degraded-retrieval caveat)', () => {
  function entry(lang: (typeof LOCALES)[number], key: string): string {
    const bare = key.replace('knowledge.', '')
    return (knowledge[lang].knowledge as Record<string, string>)[bare]
  }

  // Third instance of the "guard that agrees with its own mutant" shape the review found twice.
  // `LOCALES` is both the loop below and the list the loop is checked against, so dropping a locale
  // from it silently stops testing that locale and every `.toBe(LOCALES.length)` still passes. Pin it
  // to what the catalog itself declares.
  it('covers every locale the catalog actually declares', () => {
    expect([...LOCALES].sort()).toEqual(Object.keys(knowledge).sort())
  })

  it('has a headline and one description per reason, in every locale', () => {
    for (const lang of LOCALES) {
      expect(entry(lang, 'knowledge.degradedTitle')).toBeTruthy()
      for (const reason of DEGRADED_REASONS) {
        const text = entry(lang, degradedDescriptionKey(reason)!)
        expect(text, `${lang}/${reason}`).toBeTruthy()
        // Say what happened, not the enum name: 'reranker-unavailable' tells a user nothing.
        expect(text).not.toContain(reason)
      }
    }
  })

  it('gives each reason its own wording — different causes, different next step', () => {
    for (const lang of LOCALES) {
      const texts = DEGRADED_REASONS.map((r) => entry(lang, degradedDescriptionKey(r)!))
      expect(new Set(texts).size, lang).toBe(DEGRADED_REASONS.length)
    }
  })

  // The search pane's empty state. "No matching sections" is a claim about the knowledge base; after a
  // degraded retrieval nothing established it, so the two must not read the same in any locale.
  it('says something different when an empty result list follows a degraded search', () => {
    for (const lang of LOCALES) {
      const plain = entry(lang, 'knowledge.noMatchingSections')
      const degraded = entry(lang, 'knowledge.noMatchingSectionsDegraded')
      expect(plain, lang).toBeTruthy()
      expect(degraded, lang).toBeTruthy()
      expect(degraded, lang).not.toBe(plain)
    }
  })

  // c0ddbee — the two refusals. Same rule as the reasons above: one wording each, because a 400 is the
  // caller's to fix and a 503 is the operator's, and a shared sentence sends both to the wrong place.
  it('has a distinct wording for each refusal, in every locale', () => {
    for (const lang of LOCALES) {
      const input = entry(lang, 'knowledge.askRefusedInput')
      const unavailable = entry(lang, 'knowledge.askRefusedUnavailable')
      expect(input, lang).toBeTruthy()
      expect(unavailable, lang).toBeTruthy()
      expect(input, lang).not.toBe(unavailable)
    }
  })

  // The generic fallback used to be one hard-coded English sentence in the store — the only
  // user-visible string in that turn that never reached this catalog. It needs a wording of its own
  // rather than the 503's: "this server cannot run that CLI" is an operator's job, "the request did
  // not get through" is a retry, and a shared sentence sends the reader to the wrong one.
  it('has its own wording for an ask that failed outright, in every locale', () => {
    for (const lang of LOCALES) {
      const failed = entry(lang, 'knowledge.askFailed')
      expect(failed, lang).toBeTruthy()
      expect(failed, lang).not.toBe(entry(lang, 'knowledge.askRefusedUnavailable'))
      expect(failed, lang).not.toBe(entry(lang, 'knowledge.askRefusedInput'))
    }
  })

  it('is actually translated, not the English string copied into de/zh', () => {
    const keys = [
      'knowledge.degradedTitle',
      'knowledge.noMatchingSectionsDegraded',
      'knowledge.askRefusedInput',
      'knowledge.askRefusedUnavailable',
      'knowledge.askFailed',
      ...DEGRADED_REASONS.map((r) => degradedDescriptionKey(r)!),
    ]
    for (const key of keys) {
      const perLocale = LOCALES.map((l) => entry(l, key))
      expect(new Set(perLocale).size, key).toBe(LOCALES.length)
    }
  })
})
