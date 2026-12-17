import type { RelayTicket } from '@/relay/contract'

// The readings of a ticket that the pipeline page's ticket desk and the run page share (docs/
// superpowers/specs/2026-10-15-pipeline-page-and-run-page-design.md, 2 and 3): one implementation,
// so a ticket reads alike wherever it is shown.

/**
 * The Font Awesome 5 icon of a ticket type. ERPNext owns the type vocabulary (`HD Ticket Type`, the
 * shipped ones are Feature, Bug, Question and Spec), so this reads words rather than matching names
 * exactly: "Feature Request" is a feature as much as "Feature" is. Any other type, and none, is a
 * plain ticket.
 */
export type TicketTypeKind = 'bug' | 'feature' | 'question' | 'spec' | 'other'

/** What a ticket type is, read off its name: the tracker's vocabulary is free text. */
export function ticketTypeKind(type: string | null | undefined): TicketTypeKind {
  const word = (type ?? '').toLowerCase()
  if (word.includes('bug')) return 'bug'
  if (word.includes('feature') || word.includes('request')) return 'feature'
  if (word.includes('question')) return 'question'
  if (word.includes('spec')) return 'spec'
  return 'other'
}

const TYPE_ICONS: Record<TicketTypeKind, string> = {
  bug: 'bug',
  feature: 'lightbulb',
  question: 'question-circle',
  spec: 'file-alt',
  other: 'ticket-alt',
}

export function ticketTypeIcon(type: string | null | undefined): string {
  return TYPE_ICONS[ticketTypeKind(type)]
}

/** The ticket's title in the current language, or in another one before none at all. */
export function ticketTitle(
  ticket: Pick<RelayTicket, 'title'> | null | undefined,
  locale: string,
): string | null {
  if (!ticket) return null
  const titles = ticket.title as Record<string, string | undefined>
  for (const lang of [locale, 'en', 'de', 'zh']) {
    const title = titles[lang]?.trim()
    if (title) return title
  }
  return null
}
