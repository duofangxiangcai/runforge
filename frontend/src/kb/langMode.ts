import { LANGS, type Lang } from './contract'

// Multi-select language columns (spec 2026-06-10-kb-ai-translation-cache §4): the document's source
// language is always shown; additionally selected languages render as extra columns in canonical
// DE→EN→ZH order. Pure selection logic — testable without the DOM.
export function columnsFor(selected: Lang[], sourceLang: Lang): Lang[] {
  return LANGS.filter((lang) => lang === sourceLang || selected.includes(lang))
}
