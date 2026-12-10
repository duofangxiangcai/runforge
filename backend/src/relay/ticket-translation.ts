// Pure helpers for RelayService's two translation calls: what a ticket or a set of drafts hands the
// translator, and how its answer is folded back, falling back to the stored or typed text.
import { BadRequestException } from '@nestjs/common'
import type { TicketTranslation } from './relay-contract'
import type { TranslationItem } from './text-translation.service'
import type { TicketProse } from './ticket-source'

// Everything goes, English included. Nothing is translated on the way in, so a ticket carries
// whatever language its author typed — a German colleague's subject is German in ERPNext, and
// so is their comment. Skipping English on the assumption that the stored copy is already
// English left exactly those tickets with no English reading, which is the one language every
// side of this relay shares. A string already in the target language comes back unchanged; the
// cost is one rendering per ticket, cached from then on.
export function ticketTranslationItems({
  subject,
  description,
  comments,
}: TicketProse): TranslationItem[] {
  return [
    { key: 'title', text: subject },
    { key: 'description', text: description },
    ...comments.map((c) => ({ key: `c:${c.id}`, text: c.text })),
  ]
}

export function toTicketTranslation(
  lang: string,
  { subject, description, comments }: TicketProse,
  translated: Record<string, string>,
): TicketTranslation {
  return {
    lang,
    // Falling back to what is stored, not to empty: with the prose skipped there is no entry to
    // read, and an absent translation means "this is already the language you asked for".
    title: translated.title ?? subject,
    description: translated.description ?? description,
    comments: Object.fromEntries(comments.map((c) => [c.id, translated[`c:${c.id}`] ?? c.text])),
  }
}

// The non-blank drafts to translate. Only `en` and `de` are accepted: translating a draft into
// Chinese would produce something that cannot be stored, so asking for it is a caller bug.
export function draftItems(texts: Record<string, string>, lang: string): TranslationItem[] {
  if (lang !== 'en' && lang !== 'de') {
    throw new BadRequestException(`Tickets are stored in English or German, not '${lang}'`)
  }
  const items = Object.entries(texts ?? {})
    .map(([key, text]) => ({ key, text: (text ?? '').trim() }))
    .filter((i) => i.text)
  if (items.length === 0) {
    throw new BadRequestException('texts must carry at least one non-empty draft')
  }
  return items
}

// An absent entry means the translator judged that draft already in the target language, so it
// stands as typed rather than coming back empty. Fields that were blank going in are left out
// entirely — the caller's box is already what it should be.
export function draftTranslation(
  items: TranslationItem[],
  translated: Record<string, string>,
): Record<string, string> {
  return Object.fromEntries(
    items.map((i) => [
      i.key,
      (Object.hasOwn(translated, i.key) ? translated[i.key] : undefined) ?? i.text,
    ]),
  )
}
