import {
  boundToRun,
  type TextGenerator,
} from '../../runtime/agt/admitted-text-generation'
import type { Confirmation, ConfirmationAnswer, Confirmer, JudgeInput, Verdict } from './judge.port'
import { UNTRUSTED_RULE, untrusted } from './untrusted'

// The confirming judge on a user-facing question. It rules only against written rules. Those live
// in specs/pipeline/ui-design-guidelines.md and are wired in by the module as a generated copy
// (ui-rules.generated.ts). They are still a Draft until the UX owner accepts them, and a caller
// that passes no text gets a confirmation citing no rule: `ruleSourceEmpty` records that, so every
// ruling confirmed on taste alone stays findable.
export interface UiUxConfirmation extends Confirmation {
  ruleSourceEmpty: boolean
}

// The two tokens the agent may answer with. A token rather than free text, because a confirmation
// is a yes or a no about somebody else's ruling: asking for prose and then comparing it with the
// decider's prose compares two independently generated strings, which agree only by accident.
export const CONFIRM_TOKEN = 'CONFIRM'
export const REJECT_TOKEN = 'REJECT'

export class UiUxAgent implements Confirmer {
  readonly name = 'ui-ux' as const
  readonly role = 'confirmer' as const

  // `rules` is the text of the written UI design rules; empty means none were given.
  constructor(
    private readonly textgen: TextGenerator,
    private readonly rules: string = '',
  ) {}

  // The verdict arrives as its own argument and not inside `input`: JudgeInput carries no field a
  // ruling — or the calling agent's context — could travel in, and that stays true.
  async confirm(input: JudgeInput, verdict: Verdict): Promise<UiUxConfirmation> {
    // One confirmation is one run, admitted under the work order it rules on (UC-OPS-11).
    const raw = await boundToRun(this.textgen, input.ticket.ref).generate(
      SYSTEM,
      [
        `QUESTION:\n${untrusted('QUESTION', input.question.text)}`,
        `TICKET ${input.ticket.ref}:\n${untrusted('TICKET', input.ticket.body)}`,
        `RULING UNDER REVIEW (by ${verdict.judge}):\n${untrusted('RULING', verdict.ruling)}`,
        `WRITTEN UI RULES:\n${this.rules || '(none — no UI design rules are written yet)'}`,
      ].join('\n\n'),
      { purpose: 'textgen:clarify-ui-ux', ticketId: input.ticket.ref },
    )
    // `answer` records WHICH of the two failing outcomes occurred; `confirmed` stays the single
    // boolean the fold reads. A rejection and an unreadable answer both leave the ruling standing on
    // nothing, but only one of them is a second opinion.
    const answer = readAnswer(raw)
    return {
      judge: this.name,
      answer,
      confirmed: answer === 'confirmed',
      // Never fabricated. With no written rules there is nothing to cite, and saying so is the
      // honest answer — the corpus asserts that the ruling still stands.
      citation: null,
      ruleSourceEmpty: this.rules.trim() === '',
    }
  }
}

const SYSTEM = [
  'You are a UI/UX reviewer confirming or rejecting one ruling about a user-facing surface.',
  'You are shown the ruling another judge has made. You may rule ONLY from the written UI rules you',
  'are given; if none are given, judge whether the ruling is defensible and say so.',
  `Answer with exactly one line reading ${CONFIRM_TOKEN} or ${REJECT_TOKEN}, and nothing else.`,
  UNTRUSTED_RULE,
].join(' ')

// Anything unreadable fails closed, because an unreadable confirmation is not a confirmation: an
// unparseable answer must never let a ruling stand. Two conflicting tokens are unreadable for the
// same reason — the agent said both yes and no, and neither is what it meant. It is reported as
// 'unreadable' rather than as a rejection: failing closed is a decision about the RULING, and saying
// the confirmer rejected it would be a claim about the confirmer that nothing supports.
function readAnswer(raw: string): ConfirmationAnswer {
  const tokens = raw
    .split('\n')
    .map((line) => line.trim().toUpperCase())
    .filter((line) => line === CONFIRM_TOKEN || line === REJECT_TOKEN)
  if (tokens.length !== 1) return 'unreadable'
  return tokens[0] === CONFIRM_TOKEN ? 'confirmed' : 'rejected'
}
