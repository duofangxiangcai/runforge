import type { SystemCandidate } from './ambiguity'

// What a run waits on while `UC-DOCAG-3`'s question is open: the text the user reads and the
// candidates their answer is checked against, built once and handed to the run store's
// `awaitAnswer`, which holds it on `RunRecord.pending`.
//
// It is a value and not a transition. The run's two transitions are the store's (`awaitAnswer` and
// `resume`), so this file adds no second pair that would have to be kept in step with them: a run
// that pauses in two places is a run whose sweep and whose resume read different fields.
//
// **A pending question holds no chain.** Nothing here touches a chain, and the question is reached
// before anything is drafted, so a request waiting on an answer costs the write path nothing: no
// clone, no draft, no grant, no round of anybody's budget. That is what makes the expiry answer of
// the design record true, that ending an unanswered request frees a record and nothing else.
//
// Pure, and it stamps no time. The run's clock belongs to the store that holds it (`expiredRuns`
// takes `nowMs` handed in for the same reason), and a value that reached for `Date.now()` would be
// that clock coming back in through the one door the design closed.

export interface PendingQuestion {
  // Rendered once, here, so the text the user reads and the candidates their answer is checked
  // against cannot drift apart.
  question: string
  candidates: SystemCandidate[]
}

/**
 * The question, and the candidates an answer to it is checked against.
 *
 * No guard on the number of candidates. Whether a list is an ambiguity is `ambiguityOf`'s single
 * rule, and a second copy of it here is how the two would come to disagree about an edge the corpus
 * never described.
 *
 * The candidates are copied out of the array they arrive in. The record outlives the call that
 * opened it, and an array the caller still holds is one a later line of the caller can shorten,
 * which would change what a stored question offers after it was asked.
 */
export function pendingQuestionOf(candidates: readonly SystemCandidate[]): PendingQuestion {
  const question = [
    'This topic exists in more than one system here, so the request needs one of them named ' +
      'before anything is drafted:',
    ...candidates.map((c) => (c.why === '' ? `- ${c.system}` : `- ${c.system}: ${c.why}`)),
    'Which one should the documentation cover?',
  ].join('\n')

  return { question, candidates: [...candidates] }
}
