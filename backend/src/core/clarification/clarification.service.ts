import { Inject, Injectable } from '@nestjs/common'
import type { SearchHit, SearchResult } from '../kb/kb-shape'
import { verifyCitation, type Citation, type CitationCheck } from './citation'
import { parseEscalations } from './escalation-protocol'
import type { Escalation, EscalationLevel } from './escalation.types'
import type { Level1Outcome } from './decision-record'
import {
  settleRuling,
  type Confirmer,
  type Judge,
  type JudgeInput,
  type JudgeMaterial,
  type KbSearch,
  type Question,
  type SettledRuling,
} from './judge.port'
import { CONFIRMING_JUDGE, DECIDING_JUDGE } from './clarification.tokens'

// The re-level names its cause. 'judges-disagree' is a confirmer that read the ruling and rejected
// it; 'confirmation-unreadable' is a confirmation nobody could read. Both re-level, and WP-38.4
// routes on this reason — "the confirmer disagreed" and "the confirmer could not be read" call for
// different responses, so one value covering both would hand it an absence dressed as an answer.
export type ReLevelReason = 'judges-disagree' | 'confirmation-unreadable'

export type Decision =
  | { outcome: 'ruled'; ruling: SettledRuling }
  | { outcome: 're-levelled'; level: EscalationLevel; reason: ReLevelReason }

@Injectable()
export class ClarificationService {
  constructor(
    @Inject(DECIDING_JUDGE) private readonly decider: Judge,
    @Inject(CONFIRMING_JUDGE) private readonly confirmer: Confirmer,
  ) {}

  // `verify` (WP-40.17 review) is the mechanical citation check `ruleOn` supplies: applied to a
  // ruling the citation rule let stand, BEFORE the confirmer is asked, for the same reason the rule
  // itself is settled first (see below). Absent, the verdict is checked for its shape only.
  async decide(
    input: JudgeInput,
    verify?: (citation: Citation) => CitationCheck,
  ): Promise<Decision> {
    const verdict = await this.decider.rule(input)
    let ruling = settleRuling(input.question, verdict)
    if (ruling.stands && verify && verdict.citation !== null) {
      const checked = verify(verdict.citation)
      if (!checked.ok) ruling = { stands: false, level: 4, refusal: checked.refusal, verdict }
    }
    if (!input.question.userFacing) {
      return { outcome: 'ruled', ruling }
    }
    // The citation rule is settled BEFORE the confirmer is consulted, for both of the reasons the
    // 2026-09-08 review found the other order getting wrong (docs/reviews/2026-09-08-done-wp-review.md,
    // WP-37.4). A refused verdict is level 4 with the verdict kept in full — the corpus says so in
    // clar-clarification-loop.md:157 — and the `re-levelled` variant carries no verdict, so settling
    // after the confirmer reported a degraded search, an unparseable output or a payload with no
    // ruling text (the three `citation: null` shapes of product-owner.agent.ts:51-53) as level 2,
    // "the plan or the spec contract is wrong", and discarded the evidence saying otherwise. And
    // there is nothing here for a second reader to confirm: the confirmer is shown a RULING, and a
    // verdict that names no written source never became one. So the confirmer is not asked at all.
    if (!ruling.stands) return { outcome: 'ruled', ruling }
    // The confirmer is SHOWN the verdict and answers yes or no about it. Folding on a `confirmed`
    // flag is the whole point: comparing the two judges' prose compares two independently generated
    // strings, which agree only by accident, so every user-facing ruling would re-level to 2 — "the
    // plan or spec contract is wrong" — and every user-facing clarification would be misrouted as a
    // plan defect.
    const confirmation = await this.confirmer.confirm(input, verdict)
    if (!confirmation.confirmed) {
      // Up one level rather than forcing a winner, and only from here: a ruling that was going to
      // stand is what the confirmer disagreed with. Level 1 is the only level a disagreement can be
      // raised from here, so the new level is 2; the routing by the new level is UC-CLAR-4's. The
      // reason carries WHY the confirmation failed, which the boolean alone cannot say.
      const reason =
        confirmation.answer === 'unreadable' ? 'confirmation-unreadable' : 'judges-disagree'
      return { outcome: 're-levelled', level: 2, reason }
    }
    // The citation requirement is applied to the DECIDER's verdict only. The confirmer's null
    // citation is legitimate while the written UI rules have no content.
    return { outcome: 'ruled', ruling }
  }

  /**
   * The level 1 path (WP-40.17): an agent's level 1 escalation, put to the judges.
   *
   * `decide` had no caller, so a level 1 was either refused outright (`SuspensionService.escalate`
   * threw on it, aborting station 2's scheduler run) or, per the guides, not raised at all. This is
   * the one place an escalation becomes a `JudgeInput`: the question from the escalation, the rest
   * from `material`, which the harness reads for the work order and the judge never inherits from
   * the calling agent (UC-CLAR-5's first scenario).
   *
   * A ruling that stands comes back as a decision record. Anything else comes back as the same
   * question at its new level, for the caller to route like any other escalation: a disagreement
   * moves it up one level (UC-CLAR-6), a refused verdict and a judge that could not be asked move it
   * to 4, since level 1 is exhausted once no written source can be named and nothing points at a
   * plan or a spec (`settleRuling`'s own reading). `material` null means the ticket, the specs or
   * the search could not be read; no judge is asked then, because a judge handed an empty ticket or
   * an untrustworthy search would rule on an absence as if it were a fact.
   */
  async ruleOn(escalation: Escalation, material: JudgeMaterial | null): Promise<Level1Outcome> {
    if (escalation.level !== 1) {
      throw new Error(`only a level 1 is put to the judges, and this is level ${escalation.level}`)
    }
    // The question as the judges read it. An unnamed kind is read as "how", which refuses a spec
    // citation, so a guess can only make a ruling harder to stand. `userFacing` is always true here,
    // whatever the escalation says: the asking agent's `userFacing: false` is its own say-so, and
    // honouring it would let the agent switch off the second judge UC-CLAR-6 requires for anything a
    // user sees (WP-40.17 review). One decider alone remains `decide`'s path for a caller that knows
    // the surface independently; no production caller does today.
    const question: Question = {
      text: escalation.question,
      kind: escalation.kind ?? 'how',
      userFacing: true,
    }
    const reLevel = (level: EscalationLevel): Escalation => ({
      ...escalation,
      level,
      classified: 're-levelled',
    })
    if (material === null) {
      return {
        kind: 're-levelled',
        question,
        reason: 'judge-material-unavailable',
        escalation: reLevel(4),
      }
    }
    // The hits every search of the judge returned, so a citation can be checked against what the
    // judge was actually shown and not against what it claims (`verifyCitation`).
    const hits: SearchHit[] = []
    const search: KbSearch = async (query) => {
      const result = await material.search(query)
      hits.push(...result.hits)
      return result
    }
    let decision: Decision
    try {
      decision = await this.decide(
        { question, specs: material.specs, ticket: material.ticket, search },
        (c) => verifyCitation(c, { specs: material.specs, hits }),
      )
    } catch {
      // A judge that failed while being asked -- a model call that errored or timed out, a search
      // that threw -- is a judge that could not be asked. Level 4, like the material that could not
      // be read: a throw here escaped `SuspensionService.escalate` and aborted the station-2 run
      // the question arose in, which is the defect this path exists to close (W-01).
      return { kind: 're-levelled', question, reason: 'judge-unavailable', escalation: reLevel(4) }
    }
    if (decision.outcome === 're-levelled') {
      return {
        kind: 're-levelled',
        question,
        reason: decision.reason,
        escalation: reLevel(decision.level),
      }
    }
    const { ruling } = decision
    if (!ruling.stands) {
      return {
        kind: 're-levelled',
        question,
        reason: 'ruling-refused',
        escalation: reLevel(ruling.level),
        refused: { refusal: ruling.refusal, verdict: ruling.verdict },
      }
    }
    const { verdict } = ruling
    // `stands` is only ever true with a citation `checkCitation` accepted, so this cannot be null.
    if (verdict.citation === null) throw new Error('a standing ruling carries a citation')
    return {
      kind: 'ruled',
      question,
      record: {
        question: question.text,
        questionKind: question.kind,
        userFacing: question.userFacing,
        ruling: verdict.ruling,
        judge: verdict.judge,
        citation: verdict.citation,
        // Every ruling on this path stood only once the confirmer confirmed it (`decide`).
        confirmedBy: this.confirmer.name,
      },
    }
  }

  // A query that returns nothing is a retrieval result and not a fact about the world — but only
  // when the result is trustworthy. `SearchResult.degraded` states the reason a search is NOT
  // trustworthy, and kb-shape.ts records why the field exists: an unattended harness that cannot
  // tell "the spec does not say so" from "the spec could not be read" goes on changing code with
  // the confidence of having looked it up. So an empty TRUSTWORTHY answer starts nothing, while a
  // degraded search is not an answer at all and is surfaced as an escalation.
  //
  // `'not-observed'` is the one degraded reason that raises nothing (W-02). It names no fault of the
  // knowledge base: the search ran inside a station-2 Pod and nothing carries its result back, so it
  // holds for every module run, and a level 4 for it put a harness-made question beside the Agents'
  // own in the log a person answers a suspension from. `run-module.ts` records it as a metric on the
  // attempt instead, and the `SearchResult` stays honestly degraded.
  escalationsFrom(result: string, search: SearchResult): Escalation[] {
    // An empty, trustworthy search marks what the agent raised (O-58); a degraded one marks nothing,
    // because "could not be read" is not "nothing was written".
    const empty = !search.degraded && search.hits.length === 0
    const raised = parseEscalations(result).map((e) =>
      empty ? { ...e, searchEmpty: true as const } : e,
    )
    if (!search.degraded || search.degraded.reason === 'not-observed') return raised
    return [
      ...raised,
      {
        level: 4,
        question: `The knowledge-base search could not be trusted (${search.degraded.reason}), so an unanswered question cannot be distinguished from an unwritten one.`,
        searched: ['supplied'],
        classified: 'unclassified-defaulted',
        raisedBy: 'harness',
      },
    ]
  }
}
