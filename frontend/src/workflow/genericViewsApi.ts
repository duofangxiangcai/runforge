import { apiFetch } from '@/api'
import type { ActionResponse, HoldReason, HumanActionName } from './contract'
import { camelRow } from './runViewsApi'

// The generic person-facing pages (P5 batch 3): HumanGate, PendingItem and Ledger. They replace the
// per-station pages (station 0 gate, station 3 quarantine/repair, station 6 drafts, release ladder).
// Every action goes through POST /api/actions (actionsApi.postAction); this file holds the reads and
// the reading of an action's answer.

// ENG §3.2 releaser table (backend engine/hac/admit.ts HOLD_ACTIONS): what releases a Hold of each
// reason. The admit pipeline still decides; the page only offers what can apply.
export const HOLD_ACTIONS: Readonly<Record<HoldReason, readonly HumanActionName[]>> = {
  decision: ['accept', 'sendback', 'rejudge', 'resume', 'comment'],
  question: ['resume', 'comment'],
  limit: ['resume', 'sendback', 'accept', 'comment'],
  failure: ['resume', 'sendback', 'rejudge', 'comment'],
  stopped: ['resume', 'comment'],
  outOfRepo: ['resume', 'comment'],
  awaiting: ['resume', 'comment'],
  interrupt: ['resume', 'comment'],
}

export const FINDING_RULINGS = ['valid', 'falsePositive', 'deferred', 'waived'] as const
export type FindingRuling = (typeof FINDING_RULINGS)[number]

// STO LedgerEntry (edges/sto/ledger.store.ts; ledger_entry rows camelCased). Served by GET /api/ledgers
// (backend engine/hac/hac.controller.ts, newest first, at most 500).
export interface LedgerEntryRow {
  ledger: string
  ownerStation: string
  key: string
  version: number
  state: 'open' | 'cleared' | 'promoted'
  payload: unknown
  schemaVersion: number
  writtenByStation: string
  runId: string | null
  ticketRef: string | null
  decisionRecordId?: string | null
  clearedAt?: string | null
  updatedAt: string
}

export interface LedgerFilter {
  name?: string
  station?: string
  state?: string
}

export async function fetchLedgerEntries(filter: LedgerFilter = {}): Promise<LedgerEntryRow[]> {
  const rows = await apiFetch<unknown>('/api/ledgers', { query: { ...filter } })
  if (!Array.isArray(rows)) throw new Error('The answer carried no rows')
  return rows.map((r) => camelRow<LedgerEntryRow>(r))
}

// What a person reads after an action. An applied action whose external Effect has not landed yet
// is `queued` (e.g. confirming a docs draft: the wiki write runs from the outbox and its outcome
// shows on the Run page), the same outcome the kb station-6 controller calls `queued`.
export type ActionOutcome =
  | { kind: 'applied' }
  | { kind: 'queued'; effects: string[] }
  | { kind: 'recorded'; have?: number; need?: number }
  | { kind: 'refused'; refusal: string; text: string }
  | { kind: 'deferred'; holdReason: string; text: string }

export function outcomeOf(resp: ActionResponse): ActionOutcome {
  switch (resp.result) {
    case 'refused':
      return { kind: 'refused', refusal: resp.kind, text: resp.text }
    case 'deferred':
      return { kind: 'deferred', holdReason: resp.holdReason, text: resp.text }
    case 'recorded':
      return { kind: 'recorded', have: resp.quorum?.have, need: resp.quorum?.need }
    case 'applied': {
      const refused = resp.effects?.find((e) => e.outcome === 'refused')
      if (refused)
        return { kind: 'refused', refusal: 'effectRefused', text: refused.text ?? refused.effect }
      const pending = (resp.effects ?? [])
        .filter((e) => e.outcome === 'pending')
        .map((e) => e.effect)
      if (pending.length > 0) return { kind: 'queued', effects: pending }
      return { kind: 'applied' }
    }
  }
}
