import { apiFetch } from '@/api'
import type { LedgerEntryRow } from './genericViewsApi'

// The docs draft a PendingItem of station `docs` holds (`backend/src/kb-api/station6-drafts.controller.ts`,
// GET only). The generic PendingItem page shows it as that station's material; the item's actions
// (confirm / redraft / discard) go through POST /api/actions like every other PendingItem. `chain` is
// the PendingItem id, `draftId` its version (a moved item answers 404).

export interface HeldDraftPiece {
  path: string
  kind: string
  content?: string
  // -1 when the draft could not measure it (counted as a removal by the class decision).
  removedLineCount: number
}

export interface HeldDraftView {
  workOrder: string | null
  confirmable: boolean
  draft: {
    chain: string
    draftId: string
    wiki: string
    pieces: HeldDraftPiece[]
    removedLines: string[]
    reviewRounds: number
    review?: { kind: 'approved' } | { kind: 'refused'; detail: string }
    checks?: { check: string; page: string; detail: string }[]
  }
  pendingItem?: {
    id: string
    version: number
    fromKind: string
    actions: string[]
    createdAt: string
  }
  // The ticket's Ledger `docs` entries (confirmed / discarded / redraft-requested / review-rejected).
  ledger?: LedgerEntryRow[]
}

export function fetchHeldDraft(itemId: string, version: number): Promise<HeldDraftView> {
  return apiFetch<HeldDraftView>(
    `/api/kb/station6/drafts/${encodeURIComponent(itemId)}/${encodeURIComponent(String(version))}`,
  )
}
