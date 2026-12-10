import type {
  ConfirmationOffer,
  Draft,
  ForcedReason,
  MechanicalFinding,
  ReviewVerdict,
  WriteDecision,
  WriteRefusal,
} from './write-shapes'

// The write gate (`WP-39.6`, D4): the one function that says whether a draft becomes a wiki page,
// and the one function that turns a refusal into a sentence a person can act on.
//
// Pure and total. Every input is handed in, there is no clock, no store and no port in here, so the
// gate can be exercised in every combination its callers can produce. The combinations are the
// whole point: this is a gate, so what has to be provable is that nothing gets through, not that
// the happy path works. The I/O around it (the review call, the audit row, minting the grant) lives
// in the service that assembles this input.
//
// Six reasons, evaluated in a fixed order, and evaluation STOPS AT THE FIRST ONE, the way
// `harness/gate/completion-gate.ts:6-9` and `harness/uc-runner/verdict/consistency.ts:46-48` both
// do: a refusal has to have one nameable author, or the person reading it fixes a symptom.
//
// The order is not "cheapest first" in machine terms, because all six are field reads. It is
// ordered by WHICH REMEDY THE READER IS SENT TO, and every step is argued rather than stated:
//
//  1. The cap. A capped draft is not a draft that failed a check, it is a request that ENDED:
//     `UC-KNOW-30` has the harness end the rounds and send the flagged draft to the user
//     (`know-knowledge-and-context-architecture.md:861-873`). Reporting a check finding on it would
//     send the requester to fix a page in a draft that accepts no more fixes.
//  2. The mechanical findings. Deterministic, already computed on the draft, and fixable by the
//     agent without a person and without a model. The corpus puts them ahead of every judgement for
//     that reason: "A check that code can run never goes to an agent" (:808-811).
//  3. The doc review. It is the one machine judgement in the sequence, and by plan decision 2 a
//     successful review is the PRECONDITION of an edit rather than advice, so a refused review ends
//     the draft here instead of travelling on as a warning. The verdict READ HERE is the one the
//     draft was produced with (`write-shapes.ts`'s `Draft.review`, settled 2026-09-10), not one
//     obtained for this decision, so this step judges what the caller was already shown rather
//     than a second reading that could contradict it. An ABSENT verdict refuses, see below.
//  4. The human confirmation. This is the one ordering choice worth arguing, and it comes AFTER the
//     review deliberately: a person must not be asked to confirm a draft the reviewer already
//     rejected. Their yes could not write it either (step 3 would refuse the next call), so asking
//     first would spend a person's attention on a dead draft and teach them that the confirmation
//     is a formality.
//  5. The stale base. After the confirmation, because a moved head does not make this draft wrong,
//     it makes it a DIFFERENT draft: a new base is a new id and therefore a new confirmation (plan
//     5.1 point 3). Reporting it earlier would send someone to redo a draft that a check or the
//     reviewer refuses anyway. The route the message names is built as of 2026-09-17. Ruling 3 of
//     the doc-agent campaign refreshes the clone and re-applies the draft. `WriteWorkspace.refresh`
//     does that, and `WriteGateService.refresh` is its caller.
//     What does NOT change is this step: the refreshed draft is a new draft with a new id, so the
//     confirmation given here never reaches it.
//  6. The grant. Last because it says the least about the draft: each of the five above names
//     something to change in it, while `no-grant` says only that THIS call was not the authorized
//     one. It is never skipped for being last, and no path returns `allowed` without it:
//     `UC-KNOW-9` grants the credential for one write, in the corpus at
//     `know-knowledge-and-context-architecture.md:238-243`, and a gate that wrote without a grant
//     would make the grant decorative.
//
// `writer-unavailable` is deliberately NOT produced here, so nobody should add a seventh step for
// it. Only the writer (D6) knows whether a write channel is bound, and it returns that refusal
// itself (`write-shapes.ts`'s `writer-unavailable` kind). It is still RENDERED here, because one
// text for every refusal is the entire reason `renderRefusal` exists.

export interface WriteGateInput {
  draft: Draft
  // What the doc-review agent said about this draft, which since 2026-09-10 is the verdict the
  // draft was PRODUCED with and carries (`write-shapes.ts`'s `Draft.review`). The gate takes it as
  // an argument rather than reading it off the draft, so this function stays the one that decides
  // and never the one that goes looking: every input is handed in.
  //
  // Optional, because a draft can legitimately carry no verdict: the reviewer is not asked when a
  // mechanical check already found something. An absent verdict REFUSES, see step 3 below.
  review?: ReviewVerdict
  humanConfirmed: boolean
  // Why the confirmation did not count, when the caller is in a position to know. It is handed in
  // rather than derived here for the same reason as everything else on this input: the four causes
  // are facts about the CALL (who the caller is, what name it sent, who opened the chain, whether
  // it acts through a run), and the gate sees none of them. It travels onto the refusal untouched,
  // so the message can name the one thing this caller has to change.
  //
  // Optional, and absent is not a fifth cause: it means the caller established none, and the
  // refusal then renders as it did before. Meaningless while `humanConfirmed` is true, since there
  // is then no refusal to carry it.
  offered?: ConfirmationOffer
  hasGrant: boolean
  // The remote head, when the caller has read it. `undefined` means it was not read, which is NOT
  // the same as "it matches": the gate cannot invent a head, and refusing every caller that did not
  // fetch would make a fetch a precondition of a decision this function is supposed to take from
  // data alone. What closes the not-read case is the push in D6, which is a compare-and-swap
  // against the head under the grant (plan 5.1 point 3), so the guarantee is not lost, it just does
  // not live here. Read as a presence check and never as a truthiness check: an empty string is a
  // head that WAS read and differs from the base, so it is stale.
  remoteHead?: string
}

const refused = (refusal: WriteRefusal): WriteDecision => ({ kind: 'refused', refusal })

// `WriteRefusal`'s `mechanical-check` kind carries no page field, while `write-shapes.ts`'s
// `MechanicalFinding` does. The page is folded into the detail here, at the one place that holds
// both, because a refusal that named a check without naming the page would send an operator to
// search a whole draft for it. The seam is read-only for this package, so this is the fold rather
// than a seventh field.
const describeFinding = (finding: MechanicalFinding): string => `${finding.page}: ${finding.detail}`

export function decideWrite(input: WriteGateInput): WriteDecision {
  const { draft } = input

  if (draft.capped) return refused({ kind: 'cap-reached', rounds: draft.rounds })

  // The FIRST finding, not all of them: `MechanicalFinding[]` is the full list on the draft and the
  // agent gets it from there, while the refusal names the one thing that stopped this write. Same
  // reason `completion-gate.ts` reports one `failedGate` out of many verdicts.
  const finding = draft.checks[0]
  if (finding !== undefined) {
    return refused({
      kind: 'mechanical-check',
      check: finding.check,
      detail: describeFinding(finding),
      // How many there are in total, next to the one that stopped this write. Naming one finding
      // and nothing else left the reader unable to tell whether fixing it ends the refusal, and
      // the number is free here: it is the length of the list the draft already carries.
      of: draft.checks.length,
    })
  }

  // A draft with NO verdict is refused, fail-closed, and the branch is written even though it is
  // unreachable while the two rules above it hold: the reviewer is skipped for exactly one reason,
  // a mechanical finding, and that finding refuses one step earlier. It is here for the day one of
  // those two moves. A gate that wrote a draft nobody had read because a FIELD WAS MISSING is
  // precisely the failure this package exists to prevent, and the alternative reading, "no verdict
  // means nothing objected", is how a gate becomes decorative.
  //
  // It is the same refusal kind as a real refusal rather than a kind of its own, because the
  // remedy is the same one: this draft has not been approved, so it is not written. The detail is
  // what tells an operator the two apart.
  if (input.review === undefined) {
    return refused({
      kind: 'review-refused',
      detail:
        'the draft carries no review verdict, so nobody has read it; a draft is written only ' +
        'on an approval that was actually given',
    })
  }

  if (input.review.kind === 'refused') {
    return refused({ kind: 'review-refused', detail: input.review.detail })
  }

  // The CLASS forces, not the length of the reasons list. A forced class carrying no reason should
  // not exist, and if it ever does it must not be the one draft that walks through: asking
  // `reasons.length > 0` here would fail open on exactly the malformed draft with the least claim
  // to trust. The reasons travel on so that the person is asked about all of them (`UC-KNOW-12`
  // classifies every path in the diff, plan 5.1 point 5).
  if (draft.class.kind === 'forced' && !input.humanConfirmed) {
    // The cause travels exactly as it was handed in, including its absence: this function decides
    // whether a confirmation was there and never why one was rejected, so inventing a cause here
    // would be the gate guessing about a call it cannot see.
    return refused({
      kind: 'needs-human-confirmation',
      reasons: draft.class.reasons,
      offered: input.offered,
    })
  }

  if (input.remoteHead !== undefined && input.remoteHead !== draft.base) {
    return refused({ kind: 'stale-base', base: draft.base, head: input.remoteHead })
  }

  if (!input.hasGrant) return refused({ kind: 'no-grant' })

  return { kind: 'allowed' }
}

// A refusal whose detail came back empty is a fault in whatever produced it. A message that just
// ends after its colon reads as truncated rather than as empty, so the absence is spelled out.
const orNoDetail = (detail: string): string => (detail === '' ? 'no detail was recorded' : detail)

// Why the removal names the page it removes: `UC-KNOW-29` owes the person a ramifications report
// before a removal (`know-knowledge-and-context-architecture.md:831-832`), and a report has
// nothing to be about unless the message says which page loses text.
//
// And why it says WHICH removal. The two shapes are two different decisions for the person who
// confirms them, so they are two sentences: a page that disappears, and a page that stays and
// loses text. Both used to render as "it removes X", which reads as the first while it was most
// often produced for the second (`forced-class.ts` forces on `removedLines !== 0`).
function renderReason(reason: ForcedReason): string {
  switch (reason.kind) {
    case 'removal':
      return reason.removes === 'page'
        ? `it deletes the page "${reason.path}"`
        : `it deletes text from "${reason.path}"`
    case 'rule-layer':
      return `it changes ${reason.layer} in "${reason.path}"`
  }
}

// What the caller has to do about a confirmation that did not count. One sentence per cause, and
// they differ in the ACTION rather than in wording: the four causes are four different things to
// change, and the single sentence they used to share named none of them.
//
// The switch has no default clause, so a fifth `ConfirmationOffer` turns the compiler red here
// instead of dropping a reader back to the sentence that says nothing.
function renderOffer(offered: ConfirmationOffer): string {
  switch (offered) {
    case 'none':
      return (
        'no confirmation was sent with this call, so the deciding person has to call authorize ' +
        'themselves and name themselves in "confirmedBy"'
      )
    case 'not-the-caller':
      return (
        'the name in "confirmedBy" is not the authenticated caller, and nobody confirms for ' +
        'anybody else, so the person named has to make this call under their own identity'
      )
    case 'the-opener':
      return (
        'the confirmation names the party that opened this chain, and a caller cannot confirm ' +
        'its own draft, so a second person has to read the draft and call authorize'
      )
    case 'agent-run':
      return (
        'this call acts through an agent run, and a run is not a person reading the draft, so ' +
        'the person has to call authorize outside a run'
      )
  }
}

// How many mechanical findings the one named finding is out of. Silent when the producer did not
// say, because a count this function invented would be a number about a draft it cannot see.
function renderFindingCount(of: number | undefined): string {
  if (of === undefined || !Number.isInteger(of) || of < 1) {
    return ''
  }
  return of === 1
    ? '; it is the only mechanical finding on this draft, so it is the only mechanical fix the ' +
        'draft owes'
    : `; it is the first of ${of} mechanical findings on this draft, so fixing it alone does not ` +
        'end the refusal'
}

// One rendering function for every call site, for the reason `WP-37.5` gives at
// `harness/agent-register/gate.ts:31-48`: two call sites with two texts drift, and then the two
// halves of one rule read as two rules.
//
// Every call site of a `WriteRefusal`, which is the chain and nothing else. The plan (5.2) says the
// event checks share this function too, and they do not: the event path produces `EventFinding` and
// never a refusal, so there is nothing here for it to render. What the two runs actually share is
// `checks/run-checks.ts`, and that is the sharing the drift argument above buys. Written down
// because the plan's sentence outlives neither the plan nor this comment.
//
// The switch has NO default clause on purpose. Adding a kind to `WriteRefusal` then turns the
// compiler red here instead of producing an empty message at whichever call site happens to hit it
// first.
//
// Tone follows `registerRefusal`: plain, specific, no exclamation. Each message names the thing its
// reader has to change, because a refusal is a normal outcome on this path and not an incident.
export function renderRefusal(refusal: WriteRefusal): string {
  switch (refusal.kind) {
    case 'cap-reached':
      // The rounds spent are the only honest number available: the refusal carries no cap
      // (`WriteRefusal`'s `cap-reached` kind in `write-shapes.ts`), this function is pure, and a
      // hardcoded ten would be a lie in a deployment that configured `KB_WRITE_FEEDBACK_CAP`
      // differently (`write-shapes.ts`'s `DEFAULT_FEEDBACK_CAP`). For a capped draft the two are
      // the same thing anyway, since the cap is what ended it.
      return (
        `this draft has spent ${refusal.rounds} feedback rounds and reached the configured ` +
        'feedback cap, so the rounds have ended and no page is written from it; a further change ' +
        'starts a new request'
      )
    case 'mechanical-check':
      return (
        `the mechanical check "${refusal.check}" refused this draft: ` +
        `${orNoDetail(refusal.detail)}${renderFindingCount(refusal.of)}`
      )
    case 'review-refused':
      // The prefix is neutral because the kind carries two different facts: a verdict that refused
      // the draft, and a draft with no verdict at all. "The doc-review agent refused this draft:
      // the draft carries no review verdict, so nobody has read it" contradicted itself inside one
      // sentence, and the remedy is the same either way, so what the prefix states is the absence
      // of an approval rather than an act by an agent that may never have run.
      return `this draft has no approval from the doc-review agent: ${orNoDetail(refusal.detail)}`
    case 'needs-human-confirmation': {
      // EVERY reason, never just the first. A message naming one of three forced pages sends the
      // person to look at a third of the draft, and they would then confirm what they read rather
      // than what they authorize.
      const listed = refusal.reasons.map(renderReason).join(', ')
      // The cause is APPENDED and never substituted for the reasons: what a person is asked to
      // confirm and why their confirmation did not count are two different things, and a reader
      // needs both. Absent leaves the sentence as it was, since a caller that established no
      // cause has nothing to tell them.
      const remedy = refusal.offered === undefined ? '' : `; ${renderOffer(refusal.offered)}`
      return (
        'this draft needs a human confirmation before it can be written, because ' +
        (listed === ''
          ? 'its class is forced while it names no reason, which is a fault in the classifier'
          : listed) +
        remedy
      )
    }
    case 'stale-base':
      // **The way forward it names is the one that exists**, and the route changed on 2026-09-17.
      // The text before it said to dispose the chain and open a new one. The merge path was not
      // built then, and a message is not the place to promise one. The text before THAT said the
      // draft "has to absorb that change" and named no way to do it. The developer settled it in
      // ruling 3 of the doc-agent campaign: the clone is refreshed and this work re-applied on the
      // wiki as it now stands, which is `WriteGateService.refresh`.
      //
      // The last clause is not a formality. A refreshed draft has a new base, so it hashes to a new
      // id. The grant this refusal came back from therefore names nothing that exists any more.
      // Whoever reads this has to authorize the new draft. A reader who expects to reuse the old
      // authorization would be back here one call later.
      return (
        `this draft was written against base ${refusal.base}, but the wiki now stands at ` +
        `${refusal.head}, so nothing is written from it; refresh this chain, which brings that ` +
        'change into the workspace and re-applies this work on top of it, and authorize the draft ' +
        'that comes out: it is a different draft, so this authorization does not carry over to it'
      )
    case 'no-grant':
      return (
        'this write carries no valid grant for this draft, so nothing is written; a grant names one ' +
        'draft in one chain, and a changed diff is a different draft that the old grant does not name'
      )
    case 'writer-unavailable':
      // TWO producers, two settings, two sentences. The kind is returned both by the writer, when
      // no write channel is bound (`wiki-writer.port.ts`), and by the service, when it cannot mint
      // a grant because `KB_WRITE_GRANT_SECRET` is unset (`write-gate.service.ts`). One text for
      // both sent the operator of the second case to the wiki credential, which is not what is
      // missing there, and the setting that is missing was named nowhere at all.
      //
      // The write-channel text is also what an unset `missing` renders as, because that is the
      // producer the kind was written for and the older of the two.
      return refusal.missing === 'grant-secret'
        ? 'this deployment cannot mint a write grant, so no draft can be authorized and no page ' +
            'is written; KB_WRITE_GRANT_SECRET is unset, and the grant is what the writer ' +
            'verifies before it pushes'
        : 'this deployment has no wiki write channel bound, so no page can be written from any ' +
            'draft; the write path is bound where the wiki credential is configured'
    case 'patch-refused':
      return (
        'the draft does not apply to the commit it names, so nothing is written: ' +
        `${refusal.detail}. The base still matches the wiki, so this is a patch that cannot be ` +
        'trusted rather than a wiki that moved, and the draft has to be produced again'
      )
  }
}
