// The clarify loop as pure orchestration (DESIGN ticket-brief-clarify §UX refinements). One "Suggest"
// click drives a whole clarification pass: ask ClarifyService whether the brief-so-far is clear
// enough and, while it wants more, put each question to the user and fold the answer back into the
// transcript. The form is filled ONCE at the end, from the clarified text, never round-by-round.
//
// All side effects are injected so this is testable without the DOM, the store, or the modal prompt:
// `clarifyRound`/`suggest` are the network seam, `ask` returns the user's answer (or null to stop;
// the shell maps a cancelled/blank prompt to null), `apply` writes fields into the form, `offline` is
// the deterministic fallback. The create form (`pipeline/components/TicketDeskCreate.vue`) is the
// thin shell that wires these in.

import type { ClarifyRoundResult, ClarifyTurn, Suggestion } from './contract'

export interface ClarifyLoopDeps {
  clarifyRound: (transcript: ClarifyTurn[]) => Promise<ClarifyRoundResult>
  suggest: (text: string) => Promise<Suggestion>
  // Ask the user one question; resolve with their answer, or null to end the loop (cancel / blank).
  ask: (question: string) => Promise<string | null>
  apply: (suggestion: Suggestion) => void
  offline: () => Suggestion
}

export type ClarifyOutcome = 'done' | 'cancelled' | 'fallback'

export interface ClarifyLoopResult {
  outcome: ClarifyOutcome
  // The consistency-check differences to warn about (done only), else null.
  warning: string[] | null
}

export async function runClarifyLoop(
  initial: ClarifyTurn[],
  deps: ClarifyLoopDeps,
): Promise<ClarifyLoopResult> {
  let filled: { suggestion: Suggestion; warning: string[] | null } | null
  // Only the clarify pass (the network seam and the prompt) falls back. `apply` runs outside it: a
  // write that throws is a bug to surface, and catching it here used to write the offline suggestion
  // over a half-applied one.
  try {
    filled = await clarify(initial, deps)
  } catch {
    deps.apply(deps.offline())
    return { outcome: 'fallback', warning: null }
  }
  if (filled === null) {
    return { outcome: 'cancelled', warning: null }
  }
  deps.apply(filled.suggestion)
  return { outcome: 'done', warning: filled.warning }
}

// Rounds until the service is done (resolving with the suggestion to fill) or the user stops (null).
// No round cap here: the service forces a final answer after its own MAX_ROUNDS (ClarifyService), and
// every round waits on a prompt the user can cancel.
async function clarify(
  initial: ClarifyTurn[],
  deps: ClarifyLoopDeps,
): Promise<{ suggestion: Suggestion; warning: string[] | null } | null> {
  let transcript = [...initial]
  for (;;) {
    const round = await deps.clarifyRound(transcript)

    if (round.phase !== 'question') {
      const warning =
        round.consistencyCheck && round.consistencyCheck.differences.length > 0
          ? round.consistencyCheck.differences
          : null
      return { suggestion: await deps.suggest(round.clarifiedText), warning }
    }

    const answer = await deps.ask(round.question)
    if (answer === null) {
      return null
    }
    transcript = [
      ...transcript,
      { role: 'question', text: round.question },
      { role: 'answer', text: answer },
    ]
  }
}
