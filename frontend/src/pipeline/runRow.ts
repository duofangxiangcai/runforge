import type { RelayTicket } from '@/relay/contract'

// The readings of a run that the pipeline page's runs list and the run page share (docs/superpowers/
// specs/2026-10-15-pipeline-page-and-run-page-design.md, 2 and 3): one implementation, so a run
// reads alike on its row and on its own page.

type Translate = (key: string, args?: Record<string, unknown>) => string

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

/** The line a run is pinned to: the name before `@` in its `workflowRef`. */
export function runLine(workflowRef: string): string {
  const at = workflowRef.indexOf('@')
  return at < 0 ? workflowRef : workflowRef.slice(0, at)
}

/** The pinned version, or null when the ref names none (or names something that is not one). */
export function runVersion(workflowRef: string): number | null {
  const at = workflowRef.indexOf('@')
  if (at < 0) return null
  const raw = workflowRef.slice(at + 1)
  return /^\d+$/.test(raw) ? Number(raw) : null
}

/**
 * A line in words: a shipped line by its display name in the workflow catalogue, one a deployment
 * added by its own name (the descriptor carries no display name).
 */
export function lineName(line: string, t: Translate): string {
  const key = `workflow.workflowName.${line}`
  const name = t(key)
  return name === key ? line : name
}

/**
 * The line and version a run is pinned to, in words: the line by its name, and the version beside it
 * when the ref names one. The header and the overview say it alike.
 */
export function lineText(workflowRef: string, t: Translate): string {
  const shown = lineName(runLine(workflowRef), t)
  const version = runVersion(workflowRef)
  return version === null ? shown : t('runPage.meta.lineVersion', { line: shown, version })
}
