import type { SearchResult } from '../kb/kb-shape'
import { checkCitation, type Citation } from './citation'
import type { EscalationLevel } from './escalation.types'

export interface Question {
  text: string
  // A how-question can never cite a spec, because specs state what must happen and not how.
  kind: 'what' | 'how'
  userFacing: boolean
}

export interface SpecSource {
  path: string
  text: string
}

export interface TicketMaterial {
  ref: string
  body: string
}

// The search CAPABILITY, not a set of results. The judge does not inherit the calling agent's
// context, so it searches for itself — the same rule UC-CLAR-1 states for the harness.
export type KbSearch = (query: string) => Promise<SearchResult>

// There is deliberately NO field the calling agent's context could travel in. JUDGE_INPUT_KEYS
// exists so a spec can assert the key set and fail the day one is added.
export interface JudgeInput {
  question: Question
  specs: SpecSource[]
  ticket: TicketMaterial
  search: KbSearch
}

// Everything a judge is handed except the question (WP-40.17). The question comes from the
// escalation; this is what the harness reads for the work order the escalation arose in, which is
// why the two travel separately up to the one place that joins them (`ClarificationService.ruleOn`).
export type JudgeMaterial = Omit<JudgeInput, 'question'>

export const JUDGE_INPUT_KEYS = [
  'question',
  'specs',
  'ticket',
  'search',
] as const satisfies readonly (keyof JudgeInput)[]

// The comment above promises a compile failure the day a field is added, and a plain `as const`
// array cannot deliver one: `satisfies` above only catches a listed key that is no longer a field.
// This catches the other direction. `Exclude` is `never` while the array lists every key of
// JudgeInput; the day one is added it becomes that key's name, the constraint `K extends never`
// fails, and this file stops compiling.
type OnlyListedJudgeInputKeys<K extends never> = K
type _JudgeInputKeysAreComplete = OnlyListedJudgeInputKeys<
  Exclude<keyof JudgeInput, (typeof JUDGE_INPUT_KEYS)[number]>
>

export type JudgeName = 'product-owner' | 'ui-ux'

export interface Verdict {
  judge: JudgeName
  ruling: string
  // null means the judge named no written source. For the decider that is a refusal; for the
  // confirmer it is legitimate, because the rules it reads have no content yet.
  citation: Citation | null
}

// The deciding judge. It produces the ruling and carries the citation requirement.
export interface Judge {
  readonly name: JudgeName
  readonly role: 'decider'
  rule(input: JudgeInput): Promise<Verdict>
}

// What the confirmer actually said. A rejection and an answer nobody could read both fail closed and
// neither lets a ruling stand, but they are not the same event: 'rejected' is a judge that read the
// ruling and disagreed with it, 'unreadable' is an answer that says nothing about the ruling at all.
// WP-38.4 routes on this signal and the two call for different responses, so they are kept apart the
// way Escalation.classified keeps "the agent judged this level 4" apart from "the harness defaulted
// it to 4".
export type ConfirmationAnswer = 'confirmed' | 'rejected' | 'unreadable'

// What a second reader returns. It is NOT a second ruling: `confirmed` is the whole answer, and the
// fold in ClarificationService turns on it. A confirmer that returned prose would leave the caller
// comparing two independently generated strings, which agrees only by accident.
export interface Confirmation {
  judge: JudgeName
  answer: ConfirmationAnswer
  // Exactly `answer === 'confirmed'`, and kept as its own field so the fold reads one boolean and no
  // call site re-derives it. An unreadable confirmation is not a confirmation.
  confirmed: boolean
  // null is legitimate here, unlike on a deciding verdict: the citation requirement binds the
  // DECIDING verdict only, and the written UI rules the confirmer reads have no content yet.
  citation: Citation | null
}

// The confirming judge. It is shown the verdict it is confirming — which is why this is a separate
// port rather than a second `Judge`: `JudgeInput` deliberately has no field a verdict could travel
// in, and widening it to carry one would open the same door the calling agent's context is kept
// out of. The verdict arrives as its own argument instead.
export interface Confirmer {
  readonly name: JudgeName
  readonly role: 'confirmer'
  confirm(input: JudgeInput, verdict: Verdict): Promise<Confirmation>
}

export type SettledRuling =
  | { stands: true; verdict: Verdict }
  | { stands: false; level: EscalationLevel; refusal: string; verdict: Verdict }

// A verdict that fails the citation rule does not stand as a level 1 ruling. It becomes level 4:
// levels 2 and 3 each name a failing artifact and nothing here points at either, and level 1 is
// exhausted by definition, since a written source was supposed to cover the question and the judge
// could not name one. UC-CLAR-5's fourth scenario already rules this way for the same shape.
// The refused verdict is kept in full, so "no judge was asked" and "a judge answered and was
// refused" stay distinguishable.
export function settleRuling(question: Question, verdict: Verdict): SettledRuling {
  const checked = checkCitation(question.kind, verdict.citation)
  if (checked.ok) return { stands: true, verdict }
  return { stands: false, level: 4, refusal: checked.refusal, verdict }
}
