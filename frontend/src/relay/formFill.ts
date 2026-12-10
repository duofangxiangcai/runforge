// AI form-fill (DESIGN-0008 §AI form-fill, REQ-0025). The demo realization is **deterministic**: it
// proposes field values (trilingual title, direction, type) from a natural-language brief. The real
// path is a bound agent via the gateway, reserved behind this seam. Either way the assistant **only
// fills** — a human reviews and submits; it never auto-submits (DESIGN-0008 §Risks). Pure + tested.

import type { RelayDirection, RelayType, Suggestion } from './contract'

export type { Suggestion }

// A tiny DE↔EN↔ZH gloss so a single brief yields a trilingual title deterministically (no model).
// Real translation is the reserved agent path; this keeps the demo offline and repeatable.
// Keyed by string rather than by the type union: `RelayType` is ERPNext's open vocabulary now, and a
// type this table has never heard of must gloss to nothing rather than crash the title builder.
const TYPE_GLOSS: Record<string, { de: string; zh: string }> = {
  Feature: { de: 'Funktion', zh: '功能' },
  Bug: { de: 'Fehler', zh: '缺陷' },
  Question: { de: 'Frage', zh: '问题' },
  Spec: { de: 'Spezifikation', zh: '规格' },
}

// Keyword → ticket type. First match wins; defaults to Feature (the most common relay item).
//
// `\b` only guards the Latin keywords. It is defined over ASCII word characters, so a Chinese keyword
// or a `?` has no boundary next to it inside Chinese text or at the end of a sentence, and a `\b`
// around them made those alternatives unmatchable. They are matched as plain substrings instead.
function inferType(text: string): RelayType {
  const t = text.toLowerCase()
  if (/\b(bug|fix|fehler|defect|crash)\b|缺陷|错误/.test(t)) {
    return 'Bug'
  }
  if (/\b(question|clarif\w*|frage)\b|问题|澄清|\?/.test(t)) {
    return 'Question'
  }
  if (/\b(spec|specification|spezifikation)\b|规格|规范/.test(t)) {
    return 'Spec'
  }
  return 'Feature'
}

// Direction from a mention of a side; defaults to DE→CN (the demo's primary follow-the-sun flow).
function inferDirection(text: string): RelayDirection {
  const t = text.toLowerCase()
  if (/\bcn→de\b|\bcn->de\b|from cn|china to|cn team/.test(t)) {
    return 'CN→DE'
  }
  return 'DE→CN'
}

// Trim a brief to a concise title (first sentence / clause, capped), then gloss it trilingually.
// Chinese terminators count too, or a Chinese brief would only ever be cut by the length cap.
function titleFrom(text: string, type: RelayType): { de: string; en: string; zh: string } {
  const en =
    text
      .trim()
      .split(/[.\n!?;。！？；]/)[0]
      .trim()
      .slice(0, 80) || 'Untitled relay ticket'
  // An unglossed type leaves the other two languages as the plain English line — a title without a
  // prefix, rather than "undefined: …".
  const gloss = TYPE_GLOSS[type]
  if (!gloss) {
    return { en, de: en, zh: en }
  }
  return {
    en,
    de: `${gloss.de}: ${en}`,
    zh: `${gloss.zh}：${en}`,
  }
}

// Propose field values from a NL brief. Returns a partial the form merges in; empty brief → no
// suggestion (nothing to propose, never a fabricated ticket).
export function suggestFields(brief: string): Suggestion {
  if (!brief.trim()) {
    return {}
  }
  const ticketType = inferType(brief)
  return {
    ticketType,
    direction: inferDirection(brief),
    title: titleFrom(brief, ticketType),
  }
}
