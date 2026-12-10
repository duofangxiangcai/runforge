import type { Citation } from './citation'
import type { Escalation } from './escalation.types'
import type { JudgeName, Question, Verdict } from './judge.port'

// A level 1 ruling that stood (WP-40.17, UC-CLAR-5, UC-CLAR-7). It carries the question it answers,
// the ruling, the judge that ruled and the written source it rules from, so a reader can check the
// answer instead of trusting it. `citation` is never null here: a verdict without one does not stand
// and never becomes a record (`settleRuling`). `confirmedBy` names the second judge of a user-facing
// ruling (UC-CLAR-6) and is null when one judge ruled alone.
export interface DecisionRecord {
  question: string
  questionKind: 'what' | 'how'
  userFacing: boolean
  ruling: string
  judge: JudgeName
  citation: Citation
  confirmedBy: JudgeName | null
}

// Why a level 1 did not stand as a ruling. The first two are `Decision`'s own re-level reasons; the
// rest belong to this path: a verdict the citation rule refused, a judge that could not be asked
// because the material it needs (the ticket, the specs, the search) could not be read, and a judge
// that failed while it was being asked (a model call that errored or timed out).
export type Level1ReLevelReason =
  | 'judges-disagree'
  | 'confirmation-unreadable'
  | 'ruling-refused'
  | 'judge-material-unavailable'
  | 'judge-unavailable'

// Both variants carry `question`: the question exactly as the judges read it, with the harness's
// own readings applied (`ClarificationService.ruleOn`), so a reader never has to re-derive them.
export type Level1Outcome =
  | { kind: 'ruled'; question: Question; record: DecisionRecord }
  | {
      kind: 're-levelled'
      question: Question
      reason: Level1ReLevelReason
      // The same question at its new level, `classified: 're-levelled'`, ready to be routed.
      escalation: Escalation
      // Present only for 'ruling-refused': the refused verdict in full, so "no judge was asked" and
      // "a judge answered and was refused" stay distinguishable (UC-CLAR-5's open question).
      refused?: { refusal: string; verdict: Verdict }
    }

// One decision record in the words station 6 reads (the `decisionRecords` field on its
// `TicketMaterial`, core/kb/write/write-shapes.ts). The source and its line are one string there
// because station 6 renders it as a line of prose and parses nothing out of it.
export function decisionRecordForStation6(record: DecisionRecord): {
  question: string
  ruling: string
  source: string
} {
  return {
    question: record.question,
    ruling: record.ruling,
    source: `${record.citation.kind} ${record.citation.source}: ${record.citation.line}`,
  }
}
