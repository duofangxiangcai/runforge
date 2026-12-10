import type { Logger } from '@nestjs/common'
import { parseFrontMatter } from '../../kb/front-matter'
import { wikiDocumentId, type WriteCorpusPort } from '../../kb/write/write-corpus'
import { WorkspaceGoneError, type WriteGateService } from '../../kb/write/write-gate.service'
import type { Draft, DraftOutcome, FeedbackOutcome } from '../../kb/write/write-shapes'
import { AgentNotAdmittedError } from '../../../runtime/agt/agent-not-admitted.error'
import type { DocAgentOutcome, DocAgentRequest } from './agent-shapes'
import { applyChangeSet, ChangeSetApplyError } from './apply'
import { placeChangeSet } from './change-placement'
import { readChangeSet, type ChangeSet } from './change-set'
import { CHANGE_SET_SYSTEM, renderChangeSet } from './change-set-prompt'
import { checkDeviation, overridesOwnMemory, type DeviationFinding } from './deviation'
import { HARNESS_CONTRADICTION, REFRESHED_INSTEAD } from './doc-agent.errors'
import {
  deadlockOf,
  harnessSaid,
  isAuthored,
  overriddenText,
  pagesOfDraft,
  readerRefused,
  settleTopic,
  wasUnread,
  withNotes,
  type Authored,
  type Conflicted,
  type DraftPlan,
  type HarnessAnswer,
  type Repaired,
} from './doc-agent.helpers'
import { draftViewOf } from './draft-view'
import type { GuidelineAsk } from './guideline-gate'
import type { AgentPage } from './pages'
import type { RunRecord, RunStorePort } from './run-store'
import { WorkspacePathError, type WorkspaceFilesPort } from './workspace-files'
import { errorMessage } from '../../util/error-message'

// The drafting half of `DocAgentService`, split out of `doc-agent.service.ts`: authoring into the
// chain's workspace, the repair loop, the recorded draft, and the refresh that brings the wiki in
// before a grant. A plain class the service constructs over its own fields, so it is no provider of
// its own; the logger and the model call are the service's, so the log context and the budget are
// unchanged.

// How many times the agent re-authors against what the harness said before it hands the draft over
// with the verdict on it. It covers both kinds of answer, the mechanical findings and a refused
// review, because the agent does the same thing with either: write the draft again.
//
// Two, and `DOC_REVIEW_ROUND_CAP` is two for the neighbouring reason. The reviewer's own two
// attempts read the SAME bytes, deliberately, because "the harness does not edit the draft between
// attempts, since authoring is the agent's"; this loop is that editing. Each attempt costs a model
// call, a workspace write and a fresh reading of the new draft, and a reason that did not go away
// twice is one more rounds will not argue away either.
export const REPAIR_ATTEMPTS = 2

// How many times an answer the reader could not read is asked for again. The neighbour of
// `REPAIR_ATTEMPTS` and the same idea one step earlier: `repaired` re-authors against what the
// harness said about a DRAFT, and this re-authors against what the reader said about an ANSWER,
// which is the round that never reached a draft at all.
//
// ONE, and the reason it is not zero is measured. An unreadable answer ended the whole request
// `unavailable` after 105, 228, 190, 218 and 186 seconds of model time in the flows that found this,
// with no draft and no chain, and the retry costs one model call against a lost request. The reason
// it is not two is the same shape as the repair bound: the second ask carries the reader's own
// sentence, so a model that writes an unreadable answer to that as well is not going to be talked
// into a readable one by a third ask.
export const UNREADABLE_RETRIES = 1

export class DocAgentDrafting {
  constructor(
    private readonly gate: WriteGateService,
    private readonly corpus: WriteCorpusPort,
    private readonly runs: RunStorePort,
    private readonly files: WorkspaceFilesPort,
    private readonly logger: Logger,
    // `DocAgentService.say`: one model call with the agent's budget on it.
    private readonly say: GuidelineAsk,
    // `DocAgentService.workingWikis`, read at call time.
    private readonly workingWikis: () => string[],
  ) {}

  // Authoring, then the gate. The pieces are written into the chain's own clone, which is
  // fetch-only and holds no credential (plan 5.1 point 1), and the gate then takes the diff out of
  // that tree: this method never builds a patch itself, because the draft's own file list must come
  // from the material rather than from its caller.
  async draft(run: RunRecord, input: DocAgentRequest, plan: DraftPlan): Promise<DocAgentOutcome> {
    const opened = await this.gate.openChain({
      wiki: run.wiki,
      actor: run.openedBy,
      // WHO THE CHAIN IS FOR, which is what decides later who may authorize and confirm it (the
      // developer's ruling of 2026-09-18). The gate reads the pair: a chain whose requester is the
      // opener is nobody's in particular and keeps the old "any human but the opener" rule, which
      // is the session lane; a chain opened by the service actor FOR a person is that person's, and
      // only they may confirm it. MEASURED before the ruling, on this very lane: a second
      // authenticated user received the single-use write grant for somebody else's draft.
      requestedBy: run.requestedBy,
      // Task 23's crossing. The presence of this text is the only signal the doc-review agent has
      // for telling this agent from Station 6, and its absence silently takes the removals-only
      // auto-approval.
      userPrompt: run.userPrompt,
    })

    // The clone goes back on every path that does not hand a draft over, and the `finally` is what
    // makes "every" true. A request that produced no draft holds no chain either: `dispose` is
    // keyed on `run.draft` and the sweep reads the same field, so a chain this method leaves
    // standing stands until the next sweep and forever once the run ends any other way. VERIFIED
    // on disk: a full wiki checkout was still in the workspace root long after the run had been
    // cancelled and answered 204, because the return above was the only branch that disposed and
    // an exception took neither. Under the OPENER, because `WriteGateService.dispose` is
    // opener-only and a dispose under the requester would be refused and leave the tree where it
    // was.
    //
    // `handed` and not a catch, so the thrown error still travels as itself: this is about the
    // clone and never about swallowing a fault. A draft that was recorded is NOT disposed, because
    // the run now names the chain and the caller is about to be handed it.
    //
    // Only this method owes it. `feedback` authors into a chain it did not open and that already
    // holds a draft, so a refusal there leaves the caller a draft to send feedback on again.
    let handed = false
    try {
      const authored = await this.author(run, opened.chain, plan, input.supplied)
      if (!isAuthored(authored)) {
        return authored
      }
      const outcome = await this.recordDraft(
        run,
        opened.chain,
        await this.repaired(
          run,
          opened.chain,
          plan,
          input.supplied,
          await this.gate.draft({ chain: opened.chain, actor: run.openedBy }),
          authored.notes,
        ),
      )
      handed = true
      // WITH THE DRAFT AND NOT AFTER IT. The person is looking at a page that is an addition beside
      // documentation this path cannot edit, and the one call that could tell them is the one that
      // hands the draft over.
      //
      // ON EVERY OUTCOME THAT CARRIES ONE, which used to be `drafted` alone. A capped chain and a
      // deadlocked one hand over a real draft to a real person, and it stands beside the same
      // foreign pages: the earlier reading said they had "a different thing to say first", which is
      // true and is not a reason to drop the sentence. `'draft' in outcome` is the whole test, so a
      // fourth outcome that carries a draft gets it without anybody remembering to add it. A
      // refusal has no draft for the sentence to be about and keeps none.
      if (plan.elsewhere === undefined) return outcome
      return 'draft' in outcome ? { ...outcome, elsewhere: plan.elsewhere } : outcome
    } finally {
      if (!handed) {
        await this.disposeQuietly(opened.chain, run.openedBy)
      }
    }
  }

  // The dispose of a chain nobody will be handed, with its own failure kept out of the way. A
  // teardown that throws inside the `finally` above would REPLACE the error the caller is being
  // given, so a failed `rm` would be reported in place of the reason the draft never happened. The
  // leak is then logged rather than raised: the tree is still there, the sweep cannot reach it, and
  // that is an operator's problem and not the caller's.
  private async disposeQuietly(chain: string, actor: string): Promise<void> {
    try {
      await this.gate.dispose({ chain, actor })
    } catch (err) {
      this.logger.warn(
        `the workspace of chain "${chain}" could not be disposed and is left behind: ` +
          errorMessage(err),
      )
    }
  }

  /**
   * Drafts, and while the mechanical checks find something, authors again with what they found.
   *
   * WHY THE FINDINGS COME BACK HERE rather than to the user. A draft the checks flagged is refused
   * by the gate one step before the review (`write-gate.service.ts`'s `reviewDraft` is not even
   * asked), so handing it over is handing somebody a draft they cannot authorize. And a mechanical
   * finding is the one kind of criticism an agent can act on with nobody in between: it names the
   * page, the check and what is wrong, and code decided all three.
   *
   * IT COSTS NO ROUND OF `UC-KNOW-30`. The gate skips `spendRound` while the stored draft carries
   * findings, and the rule lives there rather than here so every writer gets it. The review's own
   * two attempts per draft are untouched as well, for a reason that needs no code: the reviewer is
   * never asked about a flagged draft, so a repair round cannot spend one.
   *
   * BOUNDED, and the bound is small. Each attempt is a model call plus a workspace write, and a
   * check that did not pass twice is one this loop is not going to talk the model into passing.
   * What happens at the bound is that the user receives the draft WITH its findings on it
   * (`draft-view.ts`), which is the honest end: the work is visible, and so is the reason it cannot
   * be written.
   *
   * AND WHEN THE TWO ANSWERS CONTRADICT EACH OTHER, the loop says so rather than spending the rest
   * of its bound on a circle. `deadlockOf` is the reading, and what it reads travels out of here as
   * its own half of the answer: `recordDraft` turns it into the `deadlocked` outcome, which names
   * the machine check's demand and the reviewer's refusal side by side. It rode in `repairNotes`
   * before that, under a draft that looked like any other flagged one, so the one answer that says
   * "no further round changes this" was a sentence in a list of round reports. The loop settles
   * nothing either way: which of the two gives way is the person's decision and neither gate is the
   * one to overrule here.
   */
  async repaired(
    run: RunRecord,
    chain: string,
    plan: DraftPlan,
    supplied: string | undefined,
    // The draft this starts from, and it is a PARAMETER because the two lanes reach it differently:
    // a first request comes out of `WriteGateService.draft`, a revision out of its `feedback`. The
    // repair itself is the same either way and calls `draft`, since what it produces is a new draft
    // on a chain that already holds one and not another round of feedback on it.
    from: DraftOutcome | FeedbackOutcome,
    // What the round that produced `from` wrote beside it, and it SURVIVES every repair. A repair
    // round used to replace these, on the argument that the notes belong to the draft that is
    // handed over. The premise breaks in practice: the repair author writes about the intermediate
    // draft it was shown, while the user reads its words against the last draft they saw. MEASURED
    // twice, as notes saying a page "bleibt unveraendert" arriving with a round in which that page
    // had changed, and notes reporting a section as "already at the end of the page" arriving with
    // the round whose own diff put it there. So the answering round's account stays the answer, and
    // what the repairs said travels beside it as `repairs` (`draft-view.ts`'s `repairNotes`).
    notes: string[] = [],
  ): Promise<Repaired> {
    let outcome = from
    const repairs: string[] = []
    // What the harness demanded in each round this loop has answered, oldest first. It exists for
    // `deadlockOf` alone: one round's demand says nothing, and the contradiction is a shape in the
    // sequence of them.
    const answered: HarnessAnswer[] = []

    // THE BOUND IS TESTED IN THE MIDDLE, after the verdict of the draft in hand has been read and
    // before another round is spent on it. The loop used to test it at the top, and the draft the
    // last attempt produced was then handed over with nobody having looked at what the harness said
    // about it: exactly the round in which a contradiction becomes visible. The number of authoring
    // rounds is unchanged, and `REPAIR_ATTEMPTS` still bounds them.
    for (let attempt = 0; ; attempt++) {
      // A capped chain is not repaired. The cap is the end of `UC-KNOW-30`'s rounds and the flagged
      // draft is what waits for the user there, so authoring over it would replace the very thing
      // that scenario says they are handed.
      if (outcome.kind === 'capped') return { outcome, notes, repairs }
      const answer = harnessSaid(outcome.draft)
      if (answer === undefined) return { outcome, notes, repairs }

      // AN OUTAGE IS NOT A READING, so it starts no round. The gate turns a review that never
      // happened into a refusal carrying `outage` (a timeout, a throw, no model bound), and without
      // this branch that sentence reached the next authoring prompt under "The doc-review agent read
      // your last draft and refused it, for these reasons": the model was sent rewriting a page
      // nobody had objected to. MEASURED, a review killed by the answer lane's 90s timeout.
      //
      // THE DRAFT GOES OUT, and neither of the other two answers is available. Asking the reviewer
      // again is not reachable from here: the review runs inside the gate's own draft call, which
      // already asked twice (`DOC_REVIEW_ROUND_CAP`), and the only way to reach it a third time is
      // to produce another draft, which an unchanged tree refuses with `EmptyDraftError`. Ending the
      // request `unavailable` would throw away the authored draft and, on the request lane, the
      // chain with it, for a fault the draft is not guilty of. So the person is handed it with the
      // outage on it (`draft-view.ts`'s `review` carries the flag), and the next round has it read:
      // the gate no longer reuses an outage as a settled verdict.
      if (this.goesOutUnreviewed(chain, answer, outcome.draft)) return { outcome, notes, repairs }

      // The two gates disagreeing, named and then left alone. It travels as its own field rather
      // than as a line of `repairs`, because it is not a report of a round: it is the reason there
      // will be no further one, and `recordDraft` answers it as the `deadlocked` outcome.
      const deadlock = deadlockOf(answered, answer)
      if (deadlock !== undefined) return { outcome, notes, repairs, deadlock }
      if (attempt >= REPAIR_ATTEMPTS) return { outcome, notes, repairs }
      answered.push(answer)

      // THE WHOLE ROUND IS BEST EFFORT, and that is why one catch wraps both halves of it. A repair
      // only ever improves on a draft that already exists, so every way it can fail has the same
      // right answer: keep the draft in hand and hand it over with its findings on it. MEASURED
      // twice against the running backend, and both answered 500 before this: a repair that writes
      // the same text back raises `EmptyDraftError` (an unchanged tree is not a draft), and a repair
      // rewriting a 6.8 KB page ran past the model budget and raised a timeout.
      //
      // A broad catch is right HERE and nowhere else in this file: the fallback is a real outcome
      // the caller can act on, not a guess. It is logged rather than swallowed, because the other
      // thing it catches is a fault in this code, and a fault that silently produces a flagged draft
      // would look exactly like a model that could not repair one.
      try {
        // The pages the previous round wrote, so the model reads its own text beside the findings
        // about it. Not `plan.pages`, which is what the knowledge base held before this draft
        // existed: repairing against those asks the model to fix a sentence it is not being shown.
        const authored = await this.author(
          run,
          chain,
          { ...plan, pages: pagesOfDraft(outcome.draft), ...answer },
          supplied,
        )
        if (!isAuthored(authored)) return { outcome, notes, repairs }
        // THE DRAFT FIRST AND THE NOTES AFTER IT, so an attempt only ever speaks for a draft that
        // arrived. The call below is the one that can throw (an unchanged tree raises
        // `EmptyDraftError`, and a rewrite of a large page can run past the model budget), and the
        // catch then hands over the draft in hand: recording this attempt's words before it would
        // describe a round the user is not being shown. MEASURED on the running deployment as a
        // drafted outcome whose notes said the page had been removed again while its pieces carried
        // that page with full content.
        outcome = await this.gate.draft({ chain, actor: run.openedBy })
        repairs.push(...authored.notes)
      } catch (err) {
        this.logger.warn(
          `the repair of a flagged draft failed, so the draft goes out with the verdict on it: ` +
            `${errorMessage(err)}`,
        )
        return { outcome, notes, repairs }
      }
    }
  }

  // Whether the harness's answer is a review outage on a draft nobody read (see `repaired`): the
  // draft then goes out unreviewed, which is logged here, and no repair round is spent.
  private goesOutUnreviewed(chain: string, answer: HarnessAnswer, draft: Draft): boolean {
    if (!('reviewRefusal' in answer) || !wasUnread(draft)) return false
    this.logger.warn(
      `the doc-review agent did not read the draft of chain "${chain}", so it goes out ` +
        `unreviewed and no repair round is spent: ${answer.reviewRefusal}`,
    )
    return true
  }

  /**
   * Asks the model for a change set, checks every piece, and applies it into the chain's workspace.
   *
   * Returns an OUTCOME when the change cannot be authored, and the notes when the workspace now
   * holds it. The three refusals are three different things to read, so none of them is folded into
   * another: an answer that stayed unreadable across `askedChangeSet`'s retry is `unavailable`, a
   * piece that lands in the wrong layer is `refused-placement`, and an undeclared deviation is
   * `refused-deviation`.
   */
  async author(
    run: RunRecord,
    chain: string,
    plan: DraftPlan,
    supplied?: string,
    // How many times the deviation findings have already been put back to the model.
    deviationRounds = 0,
    // The overrides pages declared in earlier deviation rounds, by path, own-memory ones left out
    // (dropping that declaration IS the move its finding asks for).
    declaredBefore: ReadonlyMap<string, string> = new Map(),
  ): Promise<DocAgentOutcome | Authored> {
    // THE GATE IS ASKED, and it is asked for every chain rather than as a fallback beside a copy
    // this service keeps. The gate holds the clone: `openChain` records the workspace in its own
    // map before it hands the root back, so `rootOf` already answers for every chain this service
    // could have remembered, and for the ones it never saw as well. `feedback` is the second kind:
    // it resumes a run whose chain another call opened, possibly straight on the gate, and a copy
    // filled only by `draft` below could never answer for it.
    //
    // The other direction is what made the copy worse than redundant rather than merely equal to
    // this call. `WriteGateService.dispose` forgets the workspace BEFORE it awaits the teardown, so
    // a teardown that throws leaves the gate answering `undefined` while a copy here still named
    // the directory being removed; and the copy was read first, so the gate's honest answer never
    // won. This call fails closed instead: a chain whose clone is gone has no root, and the refusal
    // below arrives before a model is asked and before a single byte is written.
    const root = this.gate.rootOf(chain)
    if (root === undefined) {
      // `WorkspaceGoneError` for the reason `settle` gives above: the chain is known and its clone
      // is not here, which is the 410 the controller already documents, and not "this process
      // cannot address what you named".
      throw new WorkspaceGoneError(
        `The workspace of chain "${chain}" is not held by this process, so nothing can be ` +
          'authored into it. A chain is served by the instance that cloned it.',
      )
    }

    // The model call and the reading of its answer, including the one retry an unreadable answer
    // gets. Everything it can answer other than a change set is an outcome for the caller, and the
    // two kinds of refusal below are the ones that need the corpus.
    const asked = await this.askedChangeSet(run, plan, supplied)
    if (asked.kind !== 'change-set') {
      return asked
    }

    const corpus = await this.corpus.pages(this.workingWikis())
    // The layer judgement, the placement round trip and the mirrored-page refusal: `placeChangeSet`
    // is the one place they are made, and the UC-KNOW-2 eval capability grades the same call.
    const placed = placeChangeSet({
      runId: run.run,
      wiki: run.wiki,
      pieces: asked.set.pieces,
      corpus,
    })
    if (placed.kind === 'refused') return placed.outcome
    const { pieces, placements, applied } = placed

    // A repaired page that drops the declaration it made a round ago has not fixed its finding, it
    // has turned a declared deviation into an undeclared one that nothing else would catch.
    const dropped: DeviationFinding[] = pieces.flatMap((piece, i) => {
      const before = declaredBefore.get(placements[i].path)
      return piece.overrides === undefined && before !== undefined
        ? [
            {
              page: placements[i].path,
              detail:
                `the page declared an override of "${before}" in the previous draft and no longer ` +
                'does; keep a genuine deviation declared and fix the finding another way',
            },
          ]
        : []
    })
    const findings = [
      ...checkDeviation(pieces, placements, overriddenText(pieces, corpus)),
      ...dropped,
    ]
    if (findings.length > 0) {
      // THE MODEL IS ASKED AGAIN BEFORE THE PERSON IS TOLD (L-0076). A deviation finding names the
      // move that fixes it (`deviation.ts`), so it is a repair for the author and not yet a refusal
      // for the person: the rejected pieces go back as the pages under review, beside the findings,
      // exactly like a `repaired` round. Every kind of finding takes this one road, because they
      // all say what to change. The bound is `REPAIR_ATTEMPTS`; past it the refusal is as before.
      if (deviationRounds >= REPAIR_ATTEMPTS) {
        return { kind: 'refused-deviation', runId: run.run, findings }
      }
      this.logger.warn(
        `the draft of run "${run.run}" deviates, so the model is asked again ` +
          `(round ${deviationRounds + 1} of ${REPAIR_ATTEMPTS}): ` +
          findings.map((f) => f.page).join(', '),
      )
      const rejected: AgentPage[] = pieces.map((piece, i) => ({
        documentId: wikiDocumentId(placements[i].wiki, placements[i].path),
        title: placements[i].path,
        url: '',
        content: piece.text,
        facts: parseFrontMatter(piece.text).facts,
        target: { wiki: placements[i].wiki, path: placements[i].path },
      }))
      return this.author(
        run,
        chain,
        // The retried pages replace their namesakes; the material pages it did not rewrite stay.
        {
          ...plan,
          pages: [
            ...plan.pages.filter(
              (page) =>
                !rejected.some(
                  (r) =>
                    r.target?.wiki === page.target?.wiki && r.target?.path === page.target?.path,
                ),
            ),
            ...rejected,
          ],
          findings,
        },
        supplied,
        deviationRounds + 1,
        new Map([
          ...declaredBefore,
          ...pieces.flatMap((piece, i): [string, string][] =>
            piece.overrides !== undefined &&
            !overridesOwnMemory(piece.overrides, placements[i].wiki)
              ? [[placements[i].path, piece.overrides]]
              : [],
          ),
        ]),
      )
    }

    // Through the port, never through `node:fs`. `workspaceFile`'s containment guard, the change
    // set's own path rules and the removal semantics all live behind this one call.
    //
    // AND ITS REFUSAL IS AN OUTCOME, exactly as the model call above is one. `applyChangeSet`
    // raises rather than writing an approximation when a piece names a page this workspace does not
    // hold or a line the page does not carry, and `workspaceFile` raises when a path leaves the
    // clone: all three are the agent having asked for a change the material cannot carry, which is
    // "a refusal somebody sees" in `apply.ts`'s own words. Seen by nobody, though, while the throw
    // travelled out of here: no filter catches it and `asHttpError` maps no member of that family,
    // so Nest answered 500 and told a person this backend is broken. MEASURED against the running
    // backend on the acknowledged second call of a removal.
    //
    // NARROW on purpose. Anything else out of the port (a full disk, a permission) is a fault of
    // this process and keeps travelling as one.
    try {
      await applyChangeSet(root, { pieces: applied }, this.files)
    } catch (err) {
      if (!(err instanceof ChangeSetApplyError) && !(err instanceof WorkspacePathError)) throw err
      // `model-gave-up`: the agent named a page the clone does not hold, a line the page does not
      // carry or a path leaving the clone, which is an answer nobody could use and not a fault of
      // this installation. The clone is intact, so an operator sent here would find nothing to fix,
      // and the next authoring call may well name pieces the material can carry.
      return {
        kind: 'model-gave-up',
        runId: run.run,
        detail: 'the change could not be applied to the pages it names: ' + err.message,
      }
    }
    return { kind: 'authored', notes: asked.set.notes }
  }

  /**
   * Asks the model for a change set, and asks again when the reader could not read the answer.
   *
   * WHY A RETRY AND NOT A REFUSAL. An unreadable answer is the one failure of this lane that costs
   * everything and tells the person nothing: no draft, no chain, no page, and `unavailable` after
   * minutes of model time. Every other refusal in `author` is a judgement about material that
   * arrived, so it is worth reporting as it stands; this one is a shape the model can simply write
   * again, and the second ask carries the reader's own sentence about what was wrong with the
   * first.
   *
   * IT IS THE `repaired` LOOP ONE STEP EARLIER, bounded the same way and for the same reasons, and
   * the two do not overlap: `repaired` only runs with a draft in hand, and an answer that was never
   * read produced none. A repair round that answers unreadably retries here, so a repair attempt is
   * never spent on an answer nobody could read.
   *
   * WHAT IT DOES NOT RETRY is the model call failing (a budget running out, the CLI dying) and
   * every refusal that read the answer. The first is operational and a second call would meet the
   * same wall with the clock already spent; the second is not a shape problem.
   */
  private async askedChangeSet(
    run: RunRecord,
    plan: DraftPlan,
    supplied: string | undefined,
  ): Promise<DocAgentOutcome | { kind: 'change-set'; set: ChangeSet }> {
    const userText = changeSetRequest(run, plan, supplied)

    // What the reader said about the answer before this one, and `undefined` on the first ask. The
    // loop ends on a return either way, which is why it carries no condition: every attempt either
    // hands the set over or answers the caller.
    let said: string | undefined
    let spent = 0
    for (;;) {
      let answer: string
      try {
        answer = await this.say(
          CHANGE_SET_SYSTEM,
          said === undefined ? userText : [userText, readerRefused(said)].join('\n\n'),
        )
      } catch (err) {
        // A call the agent register refused (UC-OPS-11) never reached a model, so it is not the
        // model giving up: `unavailable` sends an operator to the binding that is missing, here the
        // register row, which the detail names.
        if (err instanceof AgentNotAdmittedError) {
          return { kind: 'unavailable', runId: run.run, detail: err.message }
        }
        // The model failing is an OUTCOME and not a fault of this server. It is the one call here
        // that can take minutes, and the ways it ends badly (the budget of `modelTimeoutMs` running
        // out, the CLI dying) are operational rather than programming errors: a 500 tells a person
        // this backend is broken, when what happened is that a page did not get written. MEASURED
        // twice against the running backend, once at 90s and once at 300s, both reported as 500.
        //
        // AND IT IS NOT `unavailable` EITHER, which is what it answered between that fix and
        // 2026-09-18. That word says an operator has to go and look at a binding, and there is no
        // binding to look at: the call was made, it reached the model, and the clock ran out. This
        // is the plainest case of the member that says so.
        return {
          kind: 'model-gave-up',
          runId: run.run,
          detail: 'the model did not finish writing the change: ' + errorMessage(err),
        }
      }

      const read = readChangeSet(answer)
      if (read.kind === 'read') return { kind: 'change-set', set: read.set }

      // THE AGENT'S CONCLUSION, BEFORE THE RETRY AND BEFORE THE REFUSAL. An empty change set is the
      // model reporting that it found nothing to change, or asking a question instead of writing
      // pieces, and neither of those is a failure of anything. It leaves here as `nothing-to-write`
      // and never as `model-gave-up`: the model delivered an answer, and the answer is "no".
      //
      // It is not retried, for the reason the shape rule below states one step later: the only way
      // left to satisfy a second ask would be to invent the change it just said it had none of.
      if (read.kind === 'nothing-to-write') {
        return {
          kind: 'nothing-to-write',
          runId: run.run,
          detail: withNotes(read.detail, read.notes),
        }
      }

      // ONLY THE SHAPE IS ASKED AGAIN. An answer that parsed was read, and what refused it is a
      // judgement about what it said: an empty change set is the agent reporting that it found
      // nothing to change, and a piece the reader turned down is a piece it named. Telling that
      // model its answer could not be read would be false, and the only way left to satisfy the
      // second ask would be to invent the change it just said it had none of.
      if (!read.parsed && spent < UNREADABLE_RETRIES) {
        // Logged, because the retry is otherwise invisible: the request that succeeds on the second
        // ask looks like one that succeeded, and the minutes it took have no other explanation.
        this.logger.warn(
          `the authoring answer of run "${run.run}" could not be read, so it is asked again: ` +
            read.detail,
        )
        said = read.detail
        spent++
        continue
      }

      // THE AGENT'S OWN SENTENCE TRAVELS WITH THE HARNESS'S, when the answer parsed far enough to
      // carry one. A piece the reader turned down is a piece the agent named, and what it meant by
      // it is in its notes; reporting only the harness's sentence hands the person the half of the
      // answer they could have guessed. There are none when nothing parsed, and the detail is then
      // the harness's sentence alone.
      //
      // `model-gave-up` for both halves that reach here: an answer that never parsed across the
      // retry and one that parsed and named a piece nobody could read are the same thing to the
      // person, namely an authoring call that did not produce something usable. Neither is a
      // deployment fault, and the answer that is not a failure at all left above.
      return {
        kind: 'model-gave-up',
        runId: run.run,
        detail: withNotes(read.detail, read.notes),
      }
    }
  }

  async recordDraft(
    run: RunRecord,
    chain: string,
    produced: Repaired,
    // The draft this round started from, on the lane that has one: the draft the user gave feedback
    // on. It is what the round is measured against, so it is the draft they were last handed and
    // never whatever a repair attempt produced in between.
    previous?: Draft,
  ): Promise<DocAgentOutcome> {
    const outcome = produced.outcome
    // THE CHAIN THIS ONE REPLACES IS ENDED, because `holdDraft` overwrites the pointer and nothing
    // else ever looks at the old value again. A run holds ONE draft (`RunRecord.draft`),
    // `dispose` and `sweepRuns` both read that one field, so a second chain recorded over a first
    // made the first unreachable in every direction at once: its full wiki clone stayed on disk
    // forever, its draft could not be authorized (`authorize` reads `run.draft`) and could not be
    // disposed either. It is the leak the `finally` in `draft()` closed, arriving by another road,
    // and the road became an easy one to walk down while any follow-up on an answered run drafted
    // again.
    //
    // ONLY ANOTHER CHAIN, never this one. A round of feedback records a NEW DRAFT ID ON THE SAME
    // CHAIN, and disposing there would tear down the workspace the draft being handed over lives
    // in.
    //
    // AFTER THE POINTER MOVES and not before it, so the record never names a chain that is already
    // gone: a store write that fails then leaves the earlier draft exactly as it was, still
    // authorizable and still disposable, and the new chain is torn down by the `finally` in
    // `draft()` along with the request that could not be recorded.
    //
    // QUIETLY, for `disposeQuietly`'s own reason: the draft in hand is real and the caller is being
    // given it, so a teardown that throws must not replace their answer with a failed `rm`. The
    // tree is then still there and the sweep can no longer reach it, which is an operator's problem
    // and is logged as one.
    const replaced = run.draft
    await this.runs.holdDraft(run.run, { chain, id: outcome.draft.id })
    if (replaced !== undefined && replaced.chain !== chain) {
      await this.disposeQuietly(replaced.chain, run.openedBy)
    }
    // The VIEW and never the record. The view reads the removed lines out of the patch, which is
    // what the draft did rather than what the change set claimed it would do (`UC-DOCAG-7`).
    const draft = {
      ...draftViewOf(outcome.draft, previous),
      // Omitted when the agent said nothing, the same shape as `review` and `checks`: a key present
      // with an empty list reads as "it had something to say", which is one inference too many.
      ...(produced.notes.length === 0 ? {} : { notes: produced.notes }),
      // The harness's own repair rounds, under their own key. They are not the agent's account of
      // the change the user asked for, and folding them into `notes` is what made a repair report
      // read as a false report about the round (`draft-view.ts`'s `repairNotes`).
      ...(produced.repairs.length === 0 ? {} : { repairNotes: produced.repairs }),
      // The cap, ON EVERY VIEW and no longer on the capped outcome alone. `rounds` above says what
      // the chain has spent, this says what it may spend, and the difference is the number a person
      // is owed while they can still act on it: while the cap arrived only with the capped outcome,
      // the one answer that could state it was the one nobody needs it in any more.
      //
      // READ FROM THE GATE (`WriteGateService.feedbackCap`), which reads the draft store's
      // configured number. Not `DEFAULT_FEEDBACK_CAP` and not the environment: a ten written in
      // here would be false in every deployment that configured another one, and a second reader of
      // `KB_WRITE_FEEDBACK_CAP` would be a second answer to the question the store settles when it
      // stops the rounds. On the capped outcome it is the same number `outcome.cap` carries, from
      // the same store, so the pair cannot disagree.
      feedbackCap: this.gate.feedbackCap,
    }
    // THE CONTRADICTION IS THE ANSWER when the loop found one, and it goes out with the draft on it
    // rather than instead of it: the work stands, the person can send feedback on it or end the
    // run, and what they cannot do is authorize it while the checks still flag it. It comes before
    // the capped reading below for form only, since the two cannot both happen: a capped chain is
    // never repaired, so the loop that reads a contradiction never ran on one.
    if (produced.deadlock !== undefined) {
      return {
        kind: 'deadlocked',
        runId: run.run,
        draft,
        detail: HARNESS_CONTRADICTION,
        // The reviewer's half. The machine check's half is `draft.checks` above, structured, which
        // is why it is not rendered a second time here.
        review: produced.deadlock,
      }
    }
    return outcome.kind === 'capped'
      ? { kind: 'capped', runId: run.run, draft, cap: outcome.cap }
      : { kind: 'drafted', runId: run.run, draft }
  }

  /**
   * Brings the wiki as it now stands into this run's chain, before a grant is minted against a base
   * the wiki may already have moved past. `undefined` means nothing moved and the caller carries
   * on; anything else is the answer the person gets INSTEAD of a grant.
   *
   * **This is ruling 3 of 2026-09-17 carried out**: "refresh the clone and re-apply. Then the draft
   * goes through review AGAIN, and a refreshed draft is a new draft: it has to be authorized again,
   * never carried over on the earlier authorization. If the refresh produces merge conflicts, the
   * agent resolves them itself and the result is a new draft, which again needs review and a fresh
   * authorization." Every clause of it is a line below.
   *
   * **Why it happens HERE, on authorize.** The commit that moves the base is refused by the writer
   * at confirm time, as a compare-and-swap against the head, and by then the person has read a
   * draft, authorized it and spent a grant on it; the refusal names two commits and hands back no
   * draft, so before the recovery existed a live run lost a whole drafting session to a commit that
   * touched none of the drafted pages. Authorize is the last call this agent makes before that
   * happens and the only one it makes about the whole chain, so it is where the base can still be
   * brought forward for the price of a fetch. A person who meets the `stale-base` refusal anyway,
   * because the wiki moved in the seconds between the two calls, comes back to this call and is
   * handed the re-applied draft rather than a dead end.
   *
   * **It is the agent's road and not the person's**, and the person's is `POST
   * /api/kb/write/chains/:chain/refresh`. Two callers of `WriteGateService.refresh` and not one,
   * because a chain this agent opened is opened under the service actor: the agent refreshes as the
   * party that opened the chain, the person as the party it was opened for, and the gate admits
   * exactly those two (`requireChainParty`).
   *
   * **No grant is minted for what comes out**, which is the clause the ruling repeats twice. The
   * refreshed draft is answered as a draft and the call ENDS there; the person reads it and calls
   * authorize again. Nothing had to be revoked for that to hold: a draft id is the content hash
   * over `(wiki, base, patch)`, so a new base is a new id, and a grant names one draft in one
   * chain.
   *
   * It spends no round of `UC-KNOW-30` either, because the gate does not charge one for a draft
   * nobody asked for (`WriteGateService.refresh`), and the person asked for none of this.
   */
  async broughtForward(run: RunRecord, chain: string): Promise<DocAgentOutcome | undefined> {
    let outcome = await this.gate.refresh({ chain, actor: run.openedBy })
    if (outcome.kind === 'conflicted') {
      const unsettled = await this.settle(run, chain, outcome)
      if (unsettled !== undefined) {
        return unsettled
      }
      // AGAIN and not `draft`, which is what the outcome itself says to do: the clone already stands
      // on the fetched commit, so the second call re-applies nothing and conflicts with nothing, and
      // it is still the call that spends no round of the person's budget.
      outcome = await this.gate.refresh({ chain, actor: run.openedBy })
      if (outcome.kind === 'conflicted') {
        // The agent settled the pages and the wiki still disagrees with what it wrote. Reported
        // rather than settled a second time: a second round would author against the same pages with
        // the same instruction, and a disagreement that survived one pass is one a person has to
        // look at. The work is in the workspace and the run still holds its draft, so nothing is
        // lost by stopping here.
        //
        // `nothing-to-write` and not `unavailable`, which is where it sat until 2026-09-18. Nothing
        // failed: the settling pass ran and answered, this installation is healthy, and a wiki
        // moving under a draft is a thing that happens rather than a fault. What is left is the
        // agent having nothing it can write, with the pages named for the person who decides next.
        // It is `deadlocked`'s species, and `deadlocked` is answered as an outcome.
        return {
          kind: 'nothing-to-write',
          runId: run.run,
          detail:
            'The wiki moved while this draft was waiting, and the pages that came back ' +
            'disagreeing could not be settled: ' +
            outcome.collisions.map((one) => `${one.path} (${one.kind})`).join(', ') +
            '. They are in the workspace of this chain as they stand. Nothing was written.',
        }
      }
    }

    // The chain stands where the wiki stands, so the draft in hand is still the draft and this call
    // carries on to the grant. It is also the answer for a chain holding no draft at all, which
    // cannot happen here: `authorize` establishes one before it asks.
    if (outcome.kind === 'current') {
      return undefined
    }

    // The rounds had already ended, so no draft comes out whatever the wiki does (`UC-KNOW-30`).
    // Recorded like any other draft of this run, because the flagged draft is the one waiting for
    // the user and the run has to point at it.
    if (outcome.kind === 'capped') {
      return this.recordDraft(run, chain, {
        outcome: { kind: 'capped', draft: outcome.draft, cap: outcome.cap },
        notes: [],
        repairs: [],
      })
    }

    const recorded = await this.recordDraft(run, chain, {
      outcome: { kind: 'drafted', draft: outcome.draft },
      notes: [],
      repairs: [],
    })
    // `drafted` is the one answer that is wrong HERE and it is the one this call has to rename: the
    // person asked for a grant and is being handed a draft, which is a fact about the wiki and not
    // about their request (see `DocAgentOutcome`'s `refreshed`). The other two answers
    // `recordDraft` can give, a capped chain and a deadlock between the two gates, already say
    // something this sentence would only bury, so they travel as themselves.
    return recorded.kind === 'drafted'
      ? {
          kind: 'refreshed',
          runId: recorded.runId,
          draft: recorded.draft,
          head: outcome.head,
          detail: REFRESHED_INSTEAD,
        }
      : recorded
  }

  /**
   * The second sentence of ruling 3: the pages the re-apply could not settle are settled BY THE
   * AGENT, and what comes out of it is the next draft.
   *
   * `undefined` means the workspace now holds the resolution and the caller asks for the draft;
   * anything else is an outcome for the person, because the resolution could not be authored.
   *
   * The pages are read out of the WORKSPACE and not off the draft or out of the corpus, and that is
   * the whole point of this step: the workspace is the only place that holds the two versions
   * together. A `merged` page carries git's markers, and the other two kinds carry no marker at all
   * (`SETTLE_COLLISION`), so the file on disk is the only thing that can be shown to the model.
   */
  private async settle(
    run: RunRecord,
    chain: string,
    conflicted: Conflicted,
  ): Promise<DocAgentOutcome | undefined> {
    const root = this.gate.rootOf(chain)
    if (root === undefined) {
      // `WorkspaceGoneError` and not the 404 family: this sentence IS the one the controller spends
      // its 410 on, "a chain this process no longer holds a workspace for", and the remedy differs
      // from a 404's. Only the party gets here, because every path into this method has passed
      // `requireRequester` or opened the chain itself.
      throw new WorkspaceGoneError(
        `The workspace of chain "${chain}" is not held by this process, so the pages the wiki ` +
          'disagrees about cannot be read or settled. A chain is served by the instance that cloned it.',
      )
    }

    const pages: AgentPage[] = []
    for (const collision of conflicted.collisions) {
      const content = await this.files.read(root, collision.path)
      // A page that is not there is a collision nothing can be shown for. It is skipped rather than
      // refused, because the other pages can still be settled and a draft that settles three of four
      // is better than a request that ends; the fourth comes back on the second refresh and is
      // reported then.
      if (content === null) continue
      pages.push({
        documentId: wikiDocumentId(run.wiki, collision.path),
        title: collision.path,
        url: '',
        content,
        facts: parseFrontMatter(content).facts,
        target: { wiki: run.wiki, path: collision.path },
      })
    }
    if (pages.length === 0) {
      // The same reading as the surviving conflict above, and for the same reason: the settling
      // pass was never made because there was nothing to show a model, so nothing was attempted and
      // nothing failed. The sentence says what it says literally, and `nothing-to-write` is the
      // kind that matches it.
      return {
        kind: 'nothing-to-write',
        runId: run.run,
        detail:
          'The wiki moved while this draft was waiting and the pages it disagrees about are not in ' +
          'the workspace, so there is nothing here to settle. Nothing was written.',
      }
    }

    const plan: DraftPlan = {
      topic: settleTopic(run.userPrompt, conflicted.collisions),
      // `add` and not `remove`, even though settling a `held-back` page can end in a removal. The
      // direction decides one thing on this lane, whether the guideline gate is asked
      // (`guideline-gate.ts`), and this plan does not go through it at all: nobody is asking for a
      // new change here, the change was already judged when it was drafted.
      direction: 'add',
      material: 'existing-pages',
      pages,
      // The system the run settled on, for the reason every other plan carries it: material about
      // one system under a request naming none is how the model reaches for another one.
      ...(run.system === undefined ? {} : { system: run.system }),
    }
    const authored = await this.author(run, chain, plan)
    return isAuthored(authored) ? undefined : authored
  }
}

// The authoring prompt for one change set: the plan's fields, each optional one only when present.
function changeSetRequest(run: RunRecord, plan: DraftPlan, supplied: string | undefined): string {
  return renderChangeSet({
    topic: plan.topic,
    userPrompt: run.userPrompt,
    direction: plan.direction,
    material: plan.material,
    pages: plan.pages,
    ...(plan.drafted === undefined ? {} : { drafted: plan.drafted }),
    ...(supplied === undefined ? {} : { supplied }),
    ...(plan.citations === undefined ? {} : { citations: plan.citations }),
    ...(plan.system === undefined ? {} : { system: plan.system }),
    ...(plan.notes === undefined ? {} : { notes: plan.notes }),
    ...(plan.findings === undefined ? {} : { findings: plan.findings }),
    ...(plan.reviewRefusal === undefined ? {} : { reviewRefusal: plan.reviewRefusal }),
  })
}
