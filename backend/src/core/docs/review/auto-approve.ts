import type { DocReviewRequest, ReviewVerdict } from '../../kb/write/write-shapes'

// The two cases the harness settles without starting a review, from `UC-DOCGL-3`.
//
// Read from the corpus as written. The guidelines' own auto-approval section describes the first as
// the only case and states the second separately, and the spec's open questions record that the
// plan does not resolve which reading holds. The scenarios are the acceptance specification, and
// both are scenarios, so both are implemented.
//
// **The second case has a consequence nothing in the code will state.** A removals-only draft with a
// prompt never reaches the reviewer, so `UC-DOCGL-6`'s three-way sort of each removal never runs on
// one, and a dropped qualifier or a dropped "X, not Y" correction passes unread. What protects that
// direction is the ramifications report the documentation agent owes the user BEFORE the removal
// (`UC-KNOW-29`), not this gate. A package that removes that report removes the only thing standing
// there.
//
// Returns `null` rather than a third verdict kind for "ask the reviewer": the reviewer's answer is
// a `ReviewVerdict` and this function's answer is whether there is one already, which are two
// different questions. A third kind would put them in one type and invite a caller to treat "not
// settled" as an outcome.

export function autoApprove(request: DocReviewRequest): ReviewVerdict | null {
  const { files } = request.draft

  // "The harness approves a draft that has nothing to modify." Nothing to modify is an empty diff,
  // and it is approved rather than refused because there is no judgement left to make: a draft that
  // changes nothing cannot break a guideline.
  if (files.length === 0) return { kind: 'approved' }

  // A person is in the loop exactly when they made a request, which is the same signal that names
  // the caller. Station 6 has no prompt and therefore never reaches this branch.
  const humanInTheLoop = request.userPrompt !== undefined
  const removalsOnly = files.every((file) => file.addedLines === 0 && file.kind !== 'added')

  if (humanInTheLoop && removalsOnly) return { kind: 'approved' }

  return null
}
