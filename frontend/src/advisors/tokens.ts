// Pseudonym tokens in stored rows (backend `advisors/guards/pseudonymiser.ts`): `⟦PERSON_3⟧`,
// `⟦ADDR_2 plz=40477 Düsseldorf⟧`. Display only: a token is split out so the page can show a
// readable role label ("person 3") with the raw token beside it. Nothing here re-identifies.

export type TextPart = { text: string } | { token: string; kind: string; n: string }

const TOKEN = /⟦([A-Z]+)_(\d+)(?: [^⟦⟧\n]*)?⟧/g

/** The kinds with a label key under `advisors.token`; any other kind shows as its raw token. */
export const LABELLED_KINDS: readonly string[] = ['person', 'email', 'phone', 'iban', 'addr', 'id']

export function tokenParts(text: string): TextPart[] {
  const parts: TextPart[] = []
  let at = 0
  for (const m of text.matchAll(TOKEN)) {
    if (m.index > at) parts.push({ text: text.slice(at, m.index) })
    parts.push({ token: m[0], kind: m[1].toLowerCase(), n: m[2] })
    at = m.index + m[0].length
  }
  if (at < text.length) parts.push({ text: text.slice(at) })
  return parts
}
