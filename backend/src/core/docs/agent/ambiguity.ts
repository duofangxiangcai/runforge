// The whole of `UC-DOCAG-3`'s decision: given the systems a topic could mean, ask or continue.
//
// It is ONE function at two moments, the way the guideline gate is one function on the request and
// on the feedback. The first call has no answer and produces the question. The second call has the
// answer of the user and produces the settled system. A separate `resolveAnswer` would be a second
// copy of the same rule, and the copy is where "the answer named a system nobody offered" gets
// decided differently from "the model listed one system".
//
// Pure, and it never picks. Two candidates and no answer is always a question: picking the first,
// the best scoring or the most recently written one is exactly the behaviour this use-case exists
// against, and a draft about the wrong system is worse than no draft.

export interface SystemCandidate {
  // The canonical name, as the deployment spells it. `readSystems` maps the model's spelling onto
  // this one, so everything downstream compares names that came from the same place.
  system: string
  // One line saying what makes this a candidate. It is what the question shows the user: "which
  // system did you mean" under three bare names is a question only the agent could answer.
  why: string
}

export type Ambiguity =
  // One system, or the one the user named. The work continues on it.
  | { kind: 'settled'; system: string }
  // More than one, and nothing has named which. The caller asks.
  | { kind: 'ambiguous'; candidates: SystemCandidate[] }
  // No candidate at all. Not a question (there is nothing to offer) and not a refusal (an empty
  // reading is not evidence of a problem), so the work continues with no system filter. The
  // distinction that matters is that this member never carries a system: no path here invents one.
  | { kind: 'unconstrained' }

// The folding rule, exported because `topic-prompt.ts` matches the model's spelling against the
// known list with it. Case and surrounding space only: a hyphen is part of a name here
// (`sampleapp-core` is not `sampleapp core`), and folding it would merge two real systems into one.
export const systemKeyOf = (system: string): string => system.trim().toLowerCase()

export function ambiguityOf(candidates: SystemCandidate[], chosen?: string): Ambiguity {
  if (candidates.length === 0) return { kind: 'unconstrained' }

  if (chosen !== undefined) {
    const picked = candidates.find((c) => systemKeyOf(c.system) === systemKeyOf(chosen))
    // An answer naming none of the candidates leaves the request ambiguous, and the same question
    // goes back. Taking the answer at its word instead would point the code analysis at a system
    // this deployment cannot document, and the user would get a draft about nothing.
    return picked === undefined
      ? { kind: 'ambiguous', candidates }
      : { kind: 'settled', system: picked.system }
  }

  if (candidates.length === 1) return { kind: 'settled', system: candidates[0].system }
  return { kind: 'ambiguous', candidates }
}
