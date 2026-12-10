import type { AnswerCitation } from '../../kb/answer/answer.types'
import type { KbReadService } from '../../kb/kb-read.service'
import type { WriteGateService } from '../../kb/write/write-gate.service'
import type { DocAgentOutcome, DocAgentRequest, DocumentedElsewhere } from './agent-shapes'
import { answerIdOf, answerMaterialOf, type AnswerLane } from './answer'
import { ADDITION_BESIDE, HARNESS_CONTRADICTION } from './doc-agent.errors'
import { elsewhereOf, topicOf, type DraftPlan } from './doc-agent.helpers'
import { draftViewOf } from './draft-view'
import { judgeRequest, type GuidelineAsk } from './guideline-gate'
import { foreignPages, type AgentPage } from './pages'
import type { DocumentedDraft, HeldAnswer, RunRecord, RunStorePort } from './run-store'

// The answer lane of `DocAgentService` (`UC-DOCAG-7`), split out of `doc-agent.service.ts`: the
// question answered, the answer held on the run, and the offer to document it taken up. A plain
// class the service constructs over its own fields, so it is no provider of its own; the drafting
// step it ends in is the service's (`doc-agent.draft.ts`), handed in as `draft`.
export class DocAgentQa {
  constructor(
    private readonly answers: AnswerLane,
    private readonly read: KbReadService,
    private readonly runs: RunStorePort,
    private readonly gate: WriteGateService,
    private readonly ask: GuidelineAsk,
    private readonly wikiPages: () => Promise<AgentPage[]>,
    private readonly draft: (
      run: RunRecord,
      input: DocAgentRequest,
      plan: DraftPlan,
    ) => Promise<DocAgentOutcome>,
  ) {}

  // The answer lane of `UC-DOCAG-7`, in ONE place for its two callers. `request` reaches it before
  // it has searched anything, because a question needs neither the gate nor the coverage, and
  // `proceed`'s first routing row reaches it for a request that was read as a question one lane
  // later (a resumed run re-reads its own prompt). Two copies would be two offers and two readings
  // of a lane that fails in one way.
  async answerFor(run: RunRecord, prompt: string): Promise<DocAgentOutcome> {
    const answered = await this.answers.answer(prompt, run.requestedBy)
    if (answered.kind !== 'answered') {
      // `model-gave-up` and not `unavailable`: the one way this lane refuses is a stream that ended
      // early or produced no text (`AnswerLane`), which is the generation not delivering rather
      // than anything about this installation. A degraded retrieval never reaches here at all,
      // because `answer.types.ts` states that a degraded retrieval which still found hits is
      // answered from them.
      return { kind: 'model-gave-up', runId: run.run, detail: answered.detail }
    }
    // THE ANSWER AND ITS CITATIONS GO ON THE RUN, and that is what makes the sentence below an
    // offer rather than a phrase. `documentAnswer` drafts from exactly this material, so the run is
    // where it has to be: the follow-up call carries a confirmation and nothing else, and a lane
    // that had kept nothing would have to read the request out of that confirmation.
    //
    // AND SO DOES ITS ID, which is what the follow-up names to take the offer up. One id, minted
    // here and handed out below, so the value the person echoes and the value the run is holding
    // come from one call over one text: two mintings would let a "yes" fail to match the answer it
    // was written about.
    //
    // Held before the outcome is returned, so the offer never reaches a person while the material
    // behind it is missing. A failing store fails the request here rather than promising a draft
    // the next call cannot make.
    const id = answerIdOf(answered.answer, answered.citations)
    await this.runs.holdAnswer(run.run, {
      id,
      answer: answered.answer,
      citations: answered.citations,
    })
    return {
      kind: 'answered',
      runId: run.run,
      answerId: id,
      answer: answered.answer,
      citations: answered.citations,
      offer: answered.offer,
      ...(answered.degraded ? { degraded: answered.degraded } : {}),
    }
  }

  // The offer of the answer lane, TAKEN UP (`UC-DOCAG-7`: "the agent offers to document the
  // answer"). One call, naming the run the answer came from, and this is the whole of what it does
  // differently from every other request: it drafts from the answer the run holds instead of
  // starting a fresh look.
  //
  // WHY IT SHORT-CIRCUITS EVERYTHING ABOVE IT. Neither the intent reading, nor the search, nor the
  // systems step, nor `topicOf` would be reading the request: the person's words here are a
  // confirmation ("yes, document that"), and the request is the question the run was opened for.
  // MEASURED against the running deployment twice, and the two readings failed differently. On the
  // same run the topic came off the confirmation sentence while the chain, the analysis and the
  // authoring prompt came off the question, and the draft was a page asserting the answered topic
  // is undocumented. On a fresh run the agent authored a page about the confirmation phrase itself.
  // Re-searching would also decide the coverage a second time, over a knowledge base that has just
  // been read by the answer lane, and a `documented` row would answer the offer by handing the
  // person the pages back.
  //
  // THE MATERIAL IS `user-supplied`, which is the routing table's own row for "draft from the text
  // that was handed over" (`route.ts`). It is handed over by the agent rather than by the person
  // here, and that changes nothing about the row: the draft is written from a text in the prompt
  // rather than from the pages or from the code, and the code is exactly what must NOT be read for
  // a request whose material is already settled.
  async documentAnswer(
    run: RunRecord,
    // The answer the caller named, handed in rather than read off the run again. The caller checked
    // the id against this very value, so a second read here would be a second answer to "which
    // answer is this call about".
    held: HeldAnswer,
    input: DocAgentRequest,
  ): Promise<DocAgentOutcome> {
    // ONE ANSWER IS DOCUMENTED ONCE, and the second acceptance of it is answered with the draft the
    // first one made. It comes FIRST, before the gate and long before a chain, because there is
    // nothing here to judge a second time: the same run, the same answer, the same request.
    //
    // MEASURED: the identical body sent twice answered `drafted` twice, 192 and 263 seconds, two
    // chains, 'zugferd.md' and 'zugferd-e-rechnung.md', two different code-path records. The second
    // call replaced the pointer and `recordDraft` disposed the chain it replaced, so the draft the
    // person was reading was gone, an authorization naming its id could write nothing, and no field
    // of the second outcome said any of that had happened.
    //
    // THE SAME DRAFT BACK AND NOT A REFUSAL, which is the decision between the two. This call takes
    // three to four minutes, which is longer than an ordinary client timeout, so the retry of
    // exactly this body is the normal failure mode; and nothing in this deployment can read a draft
    // back (there is no route that returns one), so a refusal would leave the person holding a
    // draft they cannot see and can only authorize blind. Returning it is also what a retry of a
    // POST is supposed to answer: the same thing the first call answered.
    //
    // A SECOND DRAFT IS STILL REACHABLE, through the lane that exists for it: feedback on this
    // draft, which revises it inside the chain that holds it and spends a round of `UC-KNOW-30`.
    if (held.documented !== undefined) {
      const again = await this.documentedAgain(run, held, held.documented)
      if (again !== undefined) return again
    }

    // THE GATE STILL RUNS, because this adds to the documentation and `UC-DOCAG-4` judges every
    // addition before anything is drafted. It judges the QUESTION and not the confirmation: the
    // gate reads the caller's own words to decide whether what they want documented falls in an
    // excluded category, and "yes, document that" names no topic at all.
    const verdict = await judgeRequest(
      { text: run.userPrompt, direction: 'add', moment: 'request' },
      this.ask,
    )
    if (verdict.kind === 'refused') {
      return { kind: 'refused-guideline', runId: run.run, detail: verdict.detail }
    }

    // The pages the answer actually cited, and no other page and no search. They are CONTEXT and
    // not the material: without them the authoring prompt states that no page documents this topic
    // yet, which is false about an answer drawn from pages that exist, and the reviewer refuses a
    // draft that repeats what another page already says. With them the author can link instead of
    // copy.
    const { cited, elsewhere } = await this.answerPages(held, run.requestedBy)
    const outcome = await this.draft(
      run,
      // The material the offer promised, in place of whatever the follow-up call carried. A person
      // who supplied something of their own beside the confirmation keeps it: it travels inside the
      // same block, under its own heading (`answerMaterialOf`).
      { ...input, supplied: answerMaterialOf(held, input.supplied) },
      {
        // THE TOPIC OF THE QUESTION, never of the confirmation. With a cited page of this wiki in
        // hand `topicOf` names the topic the way that page already names it, which is the same rule
        // every other lane follows.
        topic: topicOf(run.userPrompt, cited),
        direction: 'add',
        material: 'user-supplied',
        pages: cited,
        // The sources of the answer, for the prompt's own citation block. Passed even when the list
        // is empty, because the two are different facts: absent is a draft that documents no
        // answer, present and empty is an answer that named no source.
        citations: held.citations,
        // The system this run settled on, when the agent had to ask before it answered.
        ...(run.system === undefined ? {} : { system: run.system }),
        // THE SAME RULING ON THIS LANE. An answer is usually grounded in pages of sources this
        // write path cannot edit, so the draft that documents it is an addition BESIDE them, and
        // the person is owed the same sentence they get on the change lane. It could not be set at
        // all while `citedPages` kept only `wiki:` pages: no `wiki:` document exists in any store
        // today (`pages.ts`), so the list was empty on every live request, the prompt said no page
        // documents the topic over material taken from those very pages, and the copy the ruling
        // forbids was the likely draft.
        ...(elsewhere === undefined ? {} : { elsewhere }),
      },
    )

    // THE DRAFT IS RECORDED ON THE ANSWER, which is what makes the next acceptance of it the same
    // acceptance. Only on an outcome that CARRIES a draft: a refusal and an unavailable step
    // produced nothing, so the answer stays undocumented and the next call is a first call rather
    // than a retry.
    //
    // The round's own account travels with it (`DocumentedDraft`): `notes` and `repairNotes` are
    // written here and held nowhere else, so a replay without them would answer the same call with
    // less than this one did.
    if ('draft' in outcome) {
      await this.runs.holdAnswer(run.run, {
        ...held,
        documented: {
          chain: outcome.draft.chain,
          id: outcome.draft.draftId,
          ...(outcome.draft.notes === undefined ? {} : { notes: outcome.draft.notes }),
          ...(outcome.draft.repairNotes === undefined
            ? {}
            : { repairNotes: outcome.draft.repairNotes }),
          ...(outcome.kind === 'deadlocked' ? { deadlock: outcome.review } : {}),
        },
      })
    }
    return outcome
  }

  // The draft this answer has already produced, handed back instead of authored again. `undefined`
  // is the one case where the acceptance is authored a second time: the chain is gone, so there is
  // nothing to hand back and nothing to throw away either. It is reachable through `dispose` and
  // through the sweep.
  private async documentedAgain(
    run: RunRecord,
    held: HeldAnswer,
    documented: DocumentedDraft,
  ): Promise<DocAgentOutcome | undefined> {
    // THE RUN'S CURRENT DRAFT WINS on the chain this answer was drafted in: a round of feedback
    // records a new draft id on the SAME chain, and the draft the person is holding is the one they
    // were last handed. The recorded pair answers for a run whose pointer names another chain,
    // which nothing on this lane can produce today and which would otherwise hand back a draft this
    // answer never wrote.
    const pointer = run.draft?.chain === documented.chain ? run.draft : documented
    const draft = await this.gate.draftOf(pointer.chain, pointer.id)
    if (draft === undefined) return undefined

    // The same sentence the first answer carried, derived again rather than stored: the pages are
    // the answer's own citations, so the derivation is the one `documentAnswer` makes above, and
    // copying a page list onto the run would put the same fact in two places.
    const { elsewhere } = await this.answerPages(held, run.requestedBy)
    const carried = {
      runId: run.run,
      draft: {
        ...draftViewOf(draft),
        ...(documented.notes === undefined ? {} : { notes: documented.notes }),
        ...(documented.repairNotes === undefined ? {} : { repairNotes: documented.repairNotes }),
        feedbackCap: this.gate.feedbackCap,
      },
      ...(elsewhere === undefined ? {} : { elsewhere }),
    }
    // The three answers a draft can be handed over with, told apart exactly as they were the first
    // time: the flag on the draft itself for a chain whose rounds are spent, and the recorded
    // contradiction for a draft the two gates could not settle.
    if (draft.capped) return { kind: 'capped', ...carried, cap: this.gate.feedbackCap }
    return documented.deadlock === undefined
      ? { kind: 'drafted', ...carried }
      : {
          kind: 'deadlocked',
          ...carried,
          detail: HARNESS_CONTRADICTION,
          review: documented.deadlock,
        }
  }

  // The pages the answer cited, and the sentence a draft written from it owes the person when this
  // write path cannot edit them. ONE derivation for the two calls that need it: the acceptance that
  // authors the draft and the repeat acceptance that hands the same draft back, which stands beside
  // the same pages and owes the same sentence.
  private async answerPages(
    held: HeldAnswer,
    username: string,
  ): Promise<{ cited: AgentPage[]; elsewhere?: DocumentedElsewhere }> {
    const cited = await this.citedPages(held.citations, username)
    const foreign = foreignPages(cited)
    return {
      cited,
      ...(foreign.length === 0 ? {} : { elsewhere: elsewhereOf(ADDITION_BESIDE, cited) }),
    }
  }

  // The pages the answer cited, resolved the way the search lane resolves its hits.
  //
  // THROUGH THE READ PATH and no longer through `wikiPages()` alone. This used to keep a citation
  // only when its `documentId` named a page of a working wiki, and no source reader ingests a wiki
  // yet (`pages.ts`), so the list was EMPTY on every live request: the authoring prompt was handed
  // "No page documents this topic yet" over material drawn from pages that exist, the foreign-page
  // block was never rendered, and the lane could not tell the person what their draft stands
  // beside. A citation can name any source the knowledge base ingests, and every one of them is a
  // page the author has to see.
  //
  // THE CORPUS COPY WINS where there is one, and that is the one thing the read path cannot give:
  // a corpus page is the page file as the wiki holds it, front matter and headings included, while
  // the ingested body has been flattened on the way in (`renderChangeSet` says so to the model).
  // For a page of a working wiki the chain's own clone holds the real text, so it is read from
  // there and the store is asked only for everything else.
  //
  // `getDocument` FILTERS BY VISIBILITY, so it is asked for the person the answer was given to. A
  // citation the reader does not answer for is dropped rather than invented, exactly as `pagesOf`
  // drops such a hit.
  private async citedPages(
    citations: readonly AnswerCitation[],
    username: string,
  ): Promise<AgentPage[]> {
    if (citations.length === 0) return []
    const held = new Map((await this.wikiPages()).map((page) => [page.documentId, page]))
    const pages: AgentPage[] = []
    const seen = new Set<string>()
    for (const citation of citations) {
      // Several claims of one answer cite one page several times. The author is shown it once.
      if (seen.has(citation.documentId)) continue
      seen.add(citation.documentId)
      const mine = held.get(citation.documentId)
      if (mine !== undefined) {
        pages.push(mine)
        continue
      }
      const document = await this.read.getDocument(citation.documentId, username)
      if (document === undefined) continue
      pages.push({
        documentId: citation.documentId,
        // The same fallback chain `pagesOf` uses, so a page is named identically wherever it
        // appears.
        title: document.title.en || document.title.de || document.title.zh || citation.documentId,
        url: document.url,
        content: document.body[document.sourceLang] ?? '',
        ...(document.facts === undefined ? {} : { facts: document.facts }),
        // NO TARGET. Everything reaching this branch is a document no working wiki claims, since
        // the corpus above answered for the ones that are, and an absent target is what makes it a
        // foreign page to every reader downstream (`foreignPages`, `renderChangeSet`).
      })
    }
    return pages
  }
}
