import { describe, expect, it } from 'vitest'
import workflow from './workflow'

function keys(tree: unknown, prefix = ''): string[] {
  if (typeof tree !== 'object' || tree === null) return [prefix]
  return Object.entries(tree).flatMap(([k, v]) => keys(v, prefix ? `${prefix}.${k}` : k))
}

// Same walk as `keys()`, but keeps the leaf value instead of discarding it, so we can compare
// English against German/Chinese string-by-string rather than just key-by-key.
function flatten(tree: unknown, prefix = ''): Record<string, string> {
  if (typeof tree !== 'object' || tree === null) return { [prefix]: String(tree) }
  return Object.assign(
    {},
    ...Object.entries(tree).map(([k, v]) => flatten(v, prefix ? `${prefix}.${k}` : k)),
  )
}

// The surviving workflow catalog is small (workflow-line names and the copy toast), so every key
// must be translated in every locale: no copy-paste exemptions remain.

const EM_DASH = String.fromCharCode(0x2014)
const EN_DASH = String.fromCharCode(0x2013)

function hasDash(value: string): boolean {
  return value.includes(EM_DASH) || value.includes(EN_DASH)
}

function placeholders(value: string): string[] {
  return Array.from(value.matchAll(/\{(\w+)\}/g), (m) => m[1]).sort()
}

describe('workflow locales', () => {
  it('has the same keys in every locale, so no locale silently falls back', () => {
    const en = keys(workflow.en).sort()
    expect(keys(workflow.de).sort()).toEqual(en)
    expect(keys(workflow.zh).sort()).toEqual(en)
  })

  it('does not copy the English string into de/zh', () => {
    const en = flatten(workflow.en)
    const de = flatten(workflow.de)
    const zh = flatten(workflow.zh)
    for (const key of Object.keys(en)) {
      expect(de[key], `de.${key} copies the English string`).not.toBe(en[key])
      expect(zh[key], `zh.${key} copies the English string`).not.toBe(en[key])
    }
  })

  // A parity/copy check alone can't catch a placeholder that references a field the contract no
  // longer has (e.g. the old `{considered}`/`{advanced}` on `sweepRan` after `SweepResultView` shrank
  // to `{ ran, reason }` — that was a manual fix, not something this test would have caught, since
  // the stale placeholders were consistently present in all three locales). What this test cheaply
  // catches instead is translation drift: a locale dropping, renaming, or typo-ing a placeholder that
  // the English string still has. Asserting against the actual `SweepResultView`/view-model field
  // names would mean duplicating those field names again here — another copy to drift out of sync —
  // so this stops at cross-locale consistency rather than cross-referencing the contract types.
  // vue-i18n treats an empty message as MISSING and falls back to rendering the key itself, so a
  // deliberately blank string does not render as blank — it renders as e.g. "workflow.colActions",
  // which is exactly what both table headers showed on the real page. A blank label belongs in the
  // component as a literal '', never as an empty message here. Nothing else catches this: every unit
  // test's t() stub returns the key for blank and non-blank messages alike.
  it('has no empty message in any locale — vue-i18n would render the key instead', () => {
    for (const [locale, tree] of Object.entries({
      en: workflow.en,
      de: workflow.de,
      zh: workflow.zh,
    })) {
      for (const [key, value] of Object.entries(flatten(tree))) {
        expect(value.trim(), `${locale}.${key} is empty and would render as its own key`).not.toBe(
          '',
        )
      }
    }
  })

  // 4.27. These glyphs reached the screen: the deploys panel's "Argo CD is not configured" line
  // carried one in all three locales and the developer read it in the running app. The repo forbids
  // them in anything written into it, and a rendered string is the worst place to keep one.
  //
  // This guard covers THIS catalog only. The other locale files carry 288 more, which belong to
  // pages this round does not own, and a guard reaching them would fail a build this round cannot
  // fix (4.27, and 8 question 24 asks whether to open that as its own pass).
  it('carries no em or en dash in any value, in any locale', () => {
    // The detector has to be proven live before its silence means anything. If EM_DASH/EN_DASH came
    // out of `fromCharCode` as something no value can contain, every value below would report clean
    // and this test would pass on a catalog full of dashes.
    expect(hasDash(`a ${EM_DASH} b`), 'the em dash detector proves nothing').toBe(true)
    expect(hasDash(`7${EN_DASH}9`), 'the en dash detector proves nothing').toBe(true)
    expect(hasDash('a - b'), 'a hyphen is not a dash').toBe(false)

    const offenders: string[] = []
    for (const [locale, tree] of Object.entries({
      en: workflow.en,
      de: workflow.de,
      zh: workflow.zh,
    })) {
      for (const [key, value] of Object.entries(flatten(tree))) {
        if (hasDash(value)) offenders.push(`${locale}.${key}: ${value}`)
      }
    }
    expect(offenders, 'a dash between clauses is a colon, semicolon, comma or full stop').toEqual(
      [],
    )
  })

  // 4.30.6, and the reason it is a rule rather than a habit: these strings are the half of a palette
  // re-tasking that no visual review looks at. A value saying "green means it went well" would be
  // the first hard-coded hue in this catalog, and it would break on the next theme change, on a page
  // whose tokens come from ui-kit. Strings say what a thing MEANS; which token carries which
  // meaning lives in the stylesheet. That is why the eight colour-asserting values survived eight
  // revisions of palette work, and why revision 9 could re-task the whole palette by editing four.
  //
  // Word boundaries, not substrings: `unentered` ends in the letters of "red", and so does
  // `entered` in `legendUnentered`'s own value. A substring check would fail on the very key this
  // rule was written to protect. German compounds are the mirror case: `Begründung` contains the
  // letters of `grün`, and the boundary is what lets it through. Chinese has no word boundaries, so
  // its hues are matched as characters, which is safe because each is a hue on its own.
  // There is no exemption list, deliberately. The one value that named a hue was
  // `workflow.history.filterRedGates` ("Red gates"), and it was changed rather than exempted: a
  // documented exemption in the same commit that introduces a standing rule is how a rule stops
  // being one, and nothing about that filter needed the word. If a genuine exemption ever turns
  // up, it has to add the mechanism back with its reason, which is friction worth keeping.
  it('names no colour in any value, in any locale', () => {
    const LATIN_HUES = [
      'red',
      'green',
      'blue',
      'yellow',
      'orange',
      'amber',
      'ochre',
      'grey',
      'gray',
    ]
    const GERMAN_HUES = ['rot', 'gruen', 'blau', 'gelb', 'orange', 'ocker', 'grau']
    const CJK_HUES = ['红', '绿', '蓝', '黄', '橙', '灰']
    const word = new RegExp(
      `\\b(${[...LATIN_HUES, ...GERMAN_HUES].join('|')})\\b|` +
        `\\bgr${String.fromCharCode(0xfc)}n\\b`,
      'iu',
    )
    const cjk = new RegExp(CJK_HUES.join('|'), 'u')

    // Same posture as the dash guard: prove the detector fires before its silence means anything.
    expect(word.test('the block is green'), 'the latin hue detector is dead').toBe(true)
    expect(word.test(`gr${String.fromCharCode(0xfc)}n`), 'the umlaut hue detector is dead').toBe(
      true,
    )
    expect(cjk.test('绿色'), 'the cjk hue detector is dead').toBe(true)
    expect(word.test('not entered yet'), '"entered" must not read as "red"').toBe(false)

    const offenders: string[] = []
    for (const [locale, tree] of Object.entries({
      en: workflow.en,
      de: workflow.de,
      zh: workflow.zh,
    })) {
      for (const [key, value] of Object.entries(flatten(tree))) {
        if (word.test(value) || cjk.test(value)) offenders.push(`${locale}.${key}: ${value}`)
      }
    }
    expect(offenders, 'a string says what a thing means; the stylesheet says which colour').toEqual(
      [],
    )
  })

  it('interpolates the same {placeholders} in every locale for a given key', () => {
    const en = flatten(workflow.en)
    const de = flatten(workflow.de)
    const zh = flatten(workflow.zh)
    for (const key of Object.keys(en)) {
      const want = placeholders(en[key])
      expect(placeholders(de[key]), `de.${key}`).toEqual(want)
      expect(placeholders(zh[key]), `zh.${key}`).toEqual(want)
    }
  })
})
