import { useI18n } from '@/i18n/composable'
import type { RelayType } from '@/relay/contract'
import { MAX_FILE_BYTES, formatFileSize, rejectPick } from '@/relay/attachments'

// Label lookups and the pick policy shared by the Tickets page and its extracted components.
export function useTicketLabels() {
  const { t: tr } = useI18n()

  // Display labels for fixed enums (the contract values stay as code identifiers).
  // Keyed by plain string, not RelayStatus: ERPNext owns the vocabulary, so a status can arrive that
  // no locale here ever named (`Replied`, or anything added in Helpdesk after this build).
  const statusLabelKeys: Record<string, string> = {
    Open: 'tickets.statusOpen',
    Accepted: 'tickets.statusAccepted',
    'In Dev': 'tickets.statusInDev',
    'In Review': 'tickets.statusInReview',
    Done: 'tickets.statusDone',
    Cancelled: 'tickets.statusCancelled',
  }
  // UiList can invoke cell slots with an empty row (e.g. while mounting); an unmapped value must
  // fall back to itself instead of tr(undefined), which throws and aborts el-table column setup.
  const statusLabel = (s: string): string =>
    statusLabelKeys[s] ? tr(statusLabelKeys[s]) : String(s ?? '')

  // Same reasoning as the statuses: the vocabulary is ERPNext's `HD Ticket Type`, so a name this
  // build never listed has to render as itself rather than blow up the label lookup.
  const typeLabelKeys: Record<string, string> = {
    Feature: 'tickets.typeFeature',
    Bug: 'tickets.typeBug',
    Question: 'tickets.typeQuestion',
    Spec: 'tickets.typeSpec',
  }
  const typeLabel = (k: RelayType): string =>
    typeLabelKeys[k] ? tr(typeLabelKeys[k]) : String(k ?? '')

  // One lookup per source, so a new source is one entry here and one pair of locale keys.
  const sourceLabelKeys: Record<string, string> = {
    erpnext: 'tickets.sourceErpnext',
    jira: 'tickets.sourceJira',
    internal: 'tickets.sourceInternal',
  }
  const sourceLabel = (s: string): string =>
    sourceLabelKeys[s] ? tr(sourceLabelKeys[s]) : String(s ?? '')

  return { statusLabel, typeLabel, sourceLabel }
}

export const maxFileMb = MAX_FILE_BYTES / (1024 * 1024)

export interface PickedEntry {
  raw?: File
  uid?: number
}

export function useValidatePick() {
  const { t: tr } = useI18n()
  // The client-side half of the attachment policy: advice that saves a round trip, never enforcement
  // — the server re-checks before it creates the ticket. Returning a string makes the widget say why.
  function validatePick(file: File, currentList: unknown[]): boolean | string {
    const rejection = rejectPick(file, currentList.length)
    if (!rejection) return true
    if (rejection.kind === 'too-many') {
      return tr('tickets.attachmentTooMany', { limit: rejection.limit })
    }
    if (rejection.kind === 'too-large') {
      return tr('tickets.attachmentTooLarge', { limit: formatFileSize(rejection.limitBytes) })
    }
    return tr('tickets.attachmentBlockedType', { ext: rejection.extension })
  }
  return validatePick
}
