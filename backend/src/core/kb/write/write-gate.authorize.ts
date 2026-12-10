// The authorization half of the write gate (`write-gate.service.ts`): who may act in a chain
// (`requireOpener`, `requireRequester`, `requireChainParty`), whether a confirmation is a second
// party's (`judgeConfirmation`), and the gate decision that mints the grant
// (`decideAuthorization`). Functions over the chain record, the draft and the caller; the service
// hands in its grant settings and its clock, and nothing here is a provider of its own.
import type { ChainRecord } from './draft-store'
import { decideWrite } from './write-gate'
import { ForeignChainError } from './write-gate.errors'
import { signWriteGrant } from './write-grant'
import {
  WRITE_GRANT_TTL_MS,
  type AuthorizeOutcome,
  type ConfirmationOffer,
  type Draft,
} from './write-shapes'

// The gate decision, with the two inputs the service is the only place able to establish: is
// there a grant secret to mint with, and is the confirmation the act of a second party.
export async function decideAuthorization(
  settings: { grantSecret?: string; grantTtlMs?: number; now: () => number },
  record: ChainRecord,
  draft: Draft,
  caller: { actor: string; confirmedBy: string | undefined; viaAgent: boolean },
): Promise<AuthorizeOutcome> {
  const secret = settings.grantSecret
  if (!secret) {
    // Before the reviewer, on purpose. A deployment that cannot mint a grant cannot authorize
    // anything, so asking a model about a draft that cannot be authorized whatever it says would
    // spend a review call to reach a refusal that was already certain. Signing under an empty
    // secret is worse than refusing: it produces a token `verifyWriteGrant` rejects by design
    // (`write-grant.ts:57-66`), so the failure would land at the write rather than here.
    //
    // `missing` names WHICH of the two things a `writer-unavailable` stands for. The writer
    // returns the same kind when no write channel is bound (`wiki-writer.port.ts`), and the two
    // send an operator to two different settings: this one is `KB_WRITE_GRANT_SECRET` and has
    // nothing to do with the wiki credential the shared message used to name.
    return { kind: 'refused', refusal: { kind: 'writer-unavailable', missing: 'grant-secret' } }
  }

  // The confirmation, judged ONCE, as a verdict and its cause together. A second function asking
  // why a confirmation did not count would be a second answer to a question that already has
  // one, and the two would disagree the first time either changed; the refusal needs the cause
  // in order to name the single thing this caller has to do differently, so the one judgement
  // carries both.
  const confirmation = judgeConfirmation({
    confirmedBy: caller.confirmedBy,
    actor: caller.actor,
    openedBy: record.openedBy,
    viaAgent: caller.viaAgent,
  })

  // The CHAIN is the authority on whether the rounds have ended, not the draft that was named.
  //
  // The hole this closes: the cap refusal reads `draft.capped`, and the store flags only the
  // LATEST draft of a capped chain, because the flag belongs on the draft that waits for the user
  // (`draft-store.ts`'s `spendRound`). So every EARLIER draft of a capped chain was still
  // authorizable and writable, while `renderRefusal` and the design record both say a capped chain
  // writes nothing: "Then the harness writes no page from that draft / And the flagged draft waits
  // for the user" (know-knowledge-and-context-architecture.md:871-874) is a statement about the
  // request, and a capped request has ended whichever of its drafts is named.
  //
  // The ROUND COUNT travels with the flag rather than only the flag itself, and that is not
  // tidiness: the refusal interpolates the number (`write-gate.ts`'s `cap-reached` message), and an
  // earlier draft's own count is the count it was created with, so a flag-only fix would tell the
  // person who spent ten rounds that this draft "has spent 0 feedback rounds and reached the
  // configured feedback cap".
  //
  // A synthetic draft rather than a second gate input, so `decideWrite` keeps ONE answer to the
  // cap question and both calls below judge the same thing. Nothing else about the draft is
  // touched: the checks, the class and the base are still the drafted ones.
  // Unconditional on `record.capped` rather than "only when the draft's own flag disagrees": the
  // chain is the authority, so the draft's own two fields are overridden whatever they say, and
  // there is no case in which the two are compared and one of them wins.
  const judged: Draft = record.capped ? { ...draft, capped: true, rounds: record.rounds } : draft

  // ONE call to the gate, and the two-pass probe that used to stand here is gone.
  //
  // It existed for one purpose: to learn whether the gate would even get as far as the review,
  // so that a draft stopped by the cap or by a mechanical check did not spend a review round on
  // its way to a refusal that was already certain. Since 2026-09-10 no round is spent here at
  // all, because the review ran when the draft was produced (`draft` in `write-gate.service.ts`), so the probe would
  // now be a second run of a pure function to save nothing. Keeping it would be worse than
  // pointless: two calls where the second is the real one is exactly the arrangement in which
  // somebody later changes one of them.
  const decision = decideWrite({
    draft: judged,
    // The verdict the draft was PRODUCED with, read back rather than asked for again. Sound
    // because of the draft id: it is the content hash over `(wiki, base, patch)`, so the draft
    // this verdict is about can never have changed under it. And necessary rather than merely
    // cheaper: a second reading could contradict the verdict the caller was already shown, and
    // a draft whose verdict changes between being read and being authorized is one nobody can
    // act on.
    //
    // Taken off `draft` rather than off `judged` to say where it comes from; the two hold the
    // same field, since `judged` overrides only the cap and the round count.
    review: draft.review,
    humanConfirmed: confirmation.confirmed,
    // The cause, so the refusal can say what to do about it. It is absent exactly when the
    // confirmation counted, and then there is no refusal to carry it.
    offered: confirmation.confirmed ? undefined : confirmation.offered,
    // TRUE, always, and this is not the gate failing open. The grant is what THIS call mints, so
    // its absence cannot be a precondition of minting it; `hasGrant` exists for the CONFIRM side,
    // where a call that carries no valid grant for this draft is refused as `no-grant`
    // (`write-gate.ts`, step 6 of the refusal order above `decideWrite`). Passing false here
    // would make every authorize refuse and no write would ever be possible.
    hasGrant: true,
  })
  if (decision.kind === 'refused') {
    return { kind: 'refused', refusal: decision.refusal }
  }

  const exp = settings.now() + (settings.grantTtlMs ?? WRITE_GRANT_TTL_MS)
  return {
    kind: 'authorized',
    // The grant names ONE draft in ONE chain and expires in minutes
    // (`write-shapes.ts`'s `WriteGrantPayload`). Both halves travel from the stored draft rather
    // than from the caller's input, so a grant can never name a draft the store does not hold
    // under that pair.
    grant: signWriteGrant(
      { chain: draft.chain, draftId: draft.id, purpose: 'wiki-write', exp },
      secret,
    ),
    expiresAt: exp,
  }
}

// Does this authorize call CARRY the confirmation of a second party, rather than merely claim one.
//
// `UC-KNOW-29` splits the situation in two: on the page of the documentation agent "the caller is
// that person, so the review and the confirmation are one reading", while "over the workbench
// interface the caller and the deciding person are two parties, which is the case the forced classes
// exist for" (know-knowledge-and-context-architecture.md:833-835). This function is that
// distinction, and it is written to fail closed in all four ways it can be attacked:
//
//   * an ABSENT or blank name is no confirmation, so it never counts. Written as inequality alone,
//     an empty string would differ from the opener and read as a second person.
//   * a name that is not the party MAKING THIS CALL never counts. The corpus makes the confirmation
//     an act of the deciding person: "That person reads the draft ... and the confirmation grants
//     the write" (:831-835). Compared against the opener and nothing else, `confirmedBy` was an
//     unverified claim in free text, so the party that opened the chain could authorize its own
//     forced draft by typing somebody else's name into the field, and every forced class of
//     `UC-KNOW-12` was decorative. The deciding person therefore confirms by CALLING authorize under
//     the identity the route authenticated, and nobody confirms on anybody's behalf, not even a
//     caller who could have confirmed for itself.
//   * the OPENER'S OWN name never counts, whatever its case or padding. A caller that could confirm
//     its own draft would grant its own write, which is the two-party rule read backwards.
//   * a chain with NO recorded opener never counts either. With nobody to be a second party to,
//     nothing can be shown to come from one, and answering "confirmed" would turn a chain opened
//     without an actor into the way around the rule.
//   * a principal acting THROUGH AN AGENT RUN never counts, whoever it runs as. This one was a real
//     hole rather than a hypothetical: the forced confirmation was satisfied by any second
//     authenticated principal, and `Identity.via` says when a principal is a session acting under a
//     person's identity (`core/governance/identity.ts`). An agent run is not "that person reads the
//     draft" (`know-knowledge-and-context-architecture.md:831`), so a run could have confirmed the
//     removal of an L3 page on the person's behalf and the ramifications report would have been
//     owed to nobody.
//
//     **Why this is a confirmation that does not count and not a route that refuses outright**, since
//     the four other seams in this repository do refuse (`harness-config.controller.ts`,
//     `terminal.service.ts`, and two more): those four have nothing else to answer, and one of them
//     stamps `AI-Contribution: human` on a commit, so an agent reaching them at all is the error. On
//     THIS route the agent is the ordinary caller: it authorizes the free drafts of `UC-KNOW-12`
//     ("An addition to L5 stays the call of the caller"), and a 403 on the route would refuse the
//     path the documentation agent is built to walk. The refusal a forced draft then gets is the one
//     the seam already has for exactly this situation, `needs-human-confirmation`, rendered by
//     `renderRefusal` and carried as a 200 like every other refusal on this controller. It also
//     fails closed in the direction that matters: an agent run that omits the flag is judged as a
//     person, so the flag has to be SET by the route, which is the assertion at the route's own
//     test.
//
// Both name comparisons go through `sameParty`, so the question "are these two names one party" has
// one answer on this seam.
//
// **What this function is NOT asked**, since 2026-09-18 added a rule beside it: whether this caller
// is the person the chain was opened FOR. That is a question about who may make the call at all, so
// it is answered at the door by `requireRequester` and not a second time here. The two do not
// overlap: by the time this runs, a chain that records a requester has already refused everybody
// else, and this still has to establish that a confirmation was GIVEN, by the caller, and not by the
// opener. On the page lane those two parties are the service actor and the person who asked, which
// is the four-eyes property of `UC-KNOW-12` intact: the last branch below compares the confirmer
// against the opener, and the person who asked is not the service actor.
//
// **It answers the verdict AND the cause**, because the refusal has to name what this caller does
// differently, and four of the five ways above are four different answers to that (the fifth, a
// chain with no recorded opener, deliberately names none: see the branch). A boolean sent all of
// them to one sentence that said only that a confirmation was needed, which is where a
// single-account operator dead-ended: they could not tell whether they had sent nothing, sent the
// wrong name, or were simply the wrong person to be sending it.
export function judgeConfirmation(input: {
  confirmedBy: string | undefined
  actor: string
  openedBy: string
  viaAgent: boolean
}): { confirmed: true } | { confirmed: false; offered?: ConfirmationOffer } {
  // First, because it is about the CALLER rather than about the names: an agent run cannot be the
  // deciding person even when every name in the call lines up. The cause is reported the same way
  // round, and that ordering is the point of it: telling this caller to check `confirmedBy` would
  // send them to the one thing that is already right.
  if (input.viaAgent) {
    return { confirmed: false, offered: 'agent-run' }
  }
  const confirmer = input.confirmedBy ?? ''
  if (confirmer.trim() === '') {
    return { confirmed: false, offered: 'none' }
  }
  if (input.openedBy.trim() === '') {
    // A chain with no recorded opener, and the one refusal here that names NO cause. It is not one
    // of the four: nothing about this call is wrong, the chain has nobody to be a second party to,
    // and naming any of the four would send the caller to change something that is not the reason.
    // It is unreachable over the routes, where a chain always records the party that opened it
    // (`openChain`), so the honest answer is the plain refusal rather than an invented remedy.
    return { confirmed: false }
  }
  if (!sameParty(confirmer, input.actor)) {
    return { confirmed: false, offered: 'not-the-caller' }
  }
  if (sameParty(confirmer, input.openedBy)) {
    return { confirmed: false, offered: 'the-opener' }
  }
  return { confirmed: true }
}

// The caller has to BE the party that opened the chain. Raised as an error rather than answered as a
// boolean because there is nothing for a caller to decide here: acting in a chain that is not yours
// is not a refusal the chain records, it is a call that must not happen (`ForeignChainError`).
// The caller has to BE the party the chain was opened FOR, on a chain that records one. The
// developer's ruling of 2026-09-18: "only the person who commissioned the draft may confirm it".
//
// **What it overturns, and why the older rule was not enough.** The write lane asked one question
// about a confirmation, "is this somebody other than the opener", and a page-lane chain is opened
// under a constant service actor rather than under a person, so every human but one satisfied it.
// MEASURED on 2026-09-17 against the running deployment: a second person received a valid
// single-use grant for a draft somebody else had asked for, HTTP 200 and `kind: authorized`. On a
// FREE draft it was worse than a loose confirmation, because `decideWrite` asks for no confirmation
// at all there, so nothing on the path ever weighed a person against another.
//
// **A recorded requester who IS the opener records nothing**, and that branch is what keeps the
// session lane alive rather than a convenience. Over MCP the caller opens the chain under its own
// name (`mcp-service`), so the party that asked and the party that opened are one, and nobody can
// be their own second party (`UC-KNOW-29`). Read literally there, this rule would let the agent
// confirm its own draft and the forced confirmation of `UC-KNOW-12` would be decoration. So the two
// names being one party means there is no separate requester to bind to, and the older rule stands:
// any second party may confirm, and the opener may not. Deciding that HERE rather than at each
// caller is what keeps a caller that passes its own name from quietly weakening the gate.
//
// The four-eyes property of `UC-KNOW-12` is untouched on the page lane, and it is worth stating
// which two parties they are: the OPENER is the service actor, the CONFIRMER is the person who
// asked, and `judgeConfirmation` still reads them as two, because the service actor's name is not
// the person's. This check narrows who may CALL; it decides nothing about whether a confirmation
// counts, which stays one question with one answer in `judgeConfirmation`.
//
// It raises rather than answering a boolean, and it raises the SAME error a foreign chain does, so
// a stranger cannot tell a chain that is not theirs from one that does not exist (see
// `ForeignChainError` for why that is a 404).
export function requireRequester(record: ChainRecord, actor: string): void {
  const requester = record.requestedBy
  if (requester === undefined || sameParty(requester, record.openedBy)) {
    return
  }
  if (!sameParty(actor, requester)) {
    throw new ForeignChainError(
      'A chain opened for another party is authorized and confirmed by that party and by nobody ' +
        'else, so there is nothing here for this call to authorize or confirm. The refusal names ' +
        'neither party on purpose: a chain id is a handle, not a permission.',
    )
  }
}

// A party OF this chain: the one that opened it, or the one it was opened FOR. The question
// `refresh` asks, and the only call that asks it, because it is the only call that is neither the
// opener's alone (it has to be reachable by a person on a chain a service actor opened) nor the
// requester's alone (the agent refreshes in-process as the opener, and a chain the write path's own
// route opens records no requester at all).
//
// It is the UNION of the two checks above and never a third rule: a caller that is neither of the
// two recorded names is refused, with the same error and the same sentence a foreign chain gets, so
// a stranger still cannot tell a chain that is not theirs from one that does not exist. `sameParty`
// treats a blank name as nobody, so a chain with no recorded opener stays a chain nobody can move.
export function requireChainParty(record: ChainRecord, actor: string): void {
  if (sameParty(actor, record.openedBy)) return
  const requester = record.requestedBy
  if (requester !== undefined && sameParty(actor, requester)) return
  throw new ForeignChainError(
    'A chain is refreshed by the party that opened it or by the party it was opened for, and this ' +
      'call is from neither, so there is nothing here for it to move. The refusal names neither ' +
      'party on purpose: a chain id is a handle, not a permission.',
  )
}

export function requireOpener(record: ChainRecord, actor: string): void {
  if (!sameParty(actor, record.openedBy)) {
    throw new ForeignChainError(
      'A chain belongs to the party that opened it, and this call is not from that party, so ' +
        'there is nothing here for it to draft, revise or dispose. The refusal names neither ' +
        'party on purpose: a chain id is a handle, not a permission.',
    )
  }
}

// Are these two names one party. Trimmed and case-insensitive, because two spellings of one account
// name are the same person; a BLANK name is nobody and therefore matches nothing, not even another
// blank, which is what makes a chain with no recorded opener a chain nobody can act in or confirm
// for. One helper for both questions on this seam, so the two-party rule and the ownership of a
// chain can never disagree about whether a caller and a recorded name are the same person.
function sameParty(one: string, other: string): boolean {
  const left = one.trim().toLowerCase()
  const right = other.trim().toLowerCase()
  return left !== '' && left === right
}
