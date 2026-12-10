import type { Logger } from '@nestjs/common'
import type { WriteCorpusPort } from '../../kb/write/write-corpus'
import type { DocAgentOutcome, DocAgentRequest } from './agent-shapes'
import {
  ADDITION_BESIDE,
  CANNOT_LOOK,
  NOT_DOCUMENTED,
  NOTHING_EDITABLE,
  NOTHING_MATCHED,
  REMOVAL_LEAVES_ELSEWHERE,
} from './doc-agent.errors'
import {
  aboutSystem,
  elsewhereOf,
  recordedCodePaths,
  topicOf,
  type CodeNotes,
  type DraftPlan,
  type Looked,
} from './doc-agent.helpers'
import type { GuidelineAsk } from './guideline-gate'
import type { Intent } from './intent'
import { locationsOf } from './locations'
import { foreignPages, type AgentPage } from './pages'
import { readRamifications, removalStep } from './ramifications'
import { RAMIFICATIONS_SYSTEM, renderRamifications } from './ramifications-prompt'
import { FURTHER_CHANGES, routeRequest, type RouteStep } from './route'
import type { RunRecord, RunStorePort } from './run-store'

// The lanes of `DocAgentService`, split out of `doc-agent.service.ts`: the routing of a change
// request once it has been looked up (`proceed`), and the removal report a removal answers with
// first. A plain class the service constructs over its own fields, so it is no provider of its own.
// The steps the lanes end in are the service's and are handed in: its code reading, its answer lane
// (`doc-agent.qa.ts`) and its drafting step (`doc-agent.draft.ts`).
export class DocAgentLanes {
  constructor(
    private readonly corpus: WriteCorpusPort,
    private readonly runs: RunStorePort,
    private readonly logger: Logger,
    // `DocAgentService.say`: one model call with the agent's budget on it.
    private readonly say: GuidelineAsk,
    // `DocAgentService.workingWikis`, read at call time.
    private readonly workingWikis: () => string[],
    private readonly codeNotes: (
      topic: string,
      pages: AgentPage[],
      system?: string,
    ) => Promise<CodeNotes>,
    private readonly answerFor: (run: RunRecord, prompt: string) => Promise<DocAgentOutcome>,
    private readonly draft: (
      run: RunRecord,
      input: DocAgentRequest,
      plan: DraftPlan,
    ) => Promise<DocAgentOutcome>,
  ) {}

  // ---------------------------------------------------------------------------------------------
  // The lanes
  // ---------------------------------------------------------------------------------------------

  async proceed(
    run: RunRecord,
    input: DocAgentRequest,
    intent: Intent,
    read: Looked,
    // The system this request settled on, canonical as `ambiguityOf` spells it, or absent when
    // nothing named one (`unconstrained`, or a request that is not a change). It NARROWS THE WORK
    // rather than being recorded beside it: `UC-DOCAG-3` says the agent "continues the work on the
    // named system", and until this parameter existed the answer only cleared the question, while
    // the resumed search, the topic, the material and the code analysis were all rebuilt from the
    // prompt alone. The user then read a draft about whichever system the model had reached for.
    system?: string,
  ): Promise<DocAgentOutcome> {
    const looked = aboutSystem(read, system)
    // WHETHER THIS WRITE PATH REACHES ANY OF THE DOCUMENTATION, read once and handed to the table.
    // `AgentPage.target` is the (wiki, page path) pair a draft would be written against, and its
    // absence is a normal answer rather than a failure (`pages.ts`): a hit can name a
    // Confluence document, and until a source reader ingests a wiki it is absent for EVERY page a
    // live deployment returns. The table splits the drafting rows on it, and the two halves answer
    // differently, which is the ruling of 2026-09-17: a change in an unreachable source is reported
    // with the page named, an addition beside one is drafted where this path can write.
    const editable = looked.pages.some((page) => page.target !== undefined)
    const step = routeRequest(intent, looked.coverage, input.supplied !== undefined, editable)
    const topic = topicOf(input.prompt, looked.pages)

    switch (step.kind) {
      case 'not-editable':
        return this.notEditable(run, looked.pages)
      case 'unavailable':
        // ONE ROUTING ROW, TWO OUTCOMES, and the row is right to be one: whatever stopped the look,
        // nothing may be decided about what the knowledge base holds. What differs is who the
        // report is addressed to, which `look` settled when it produced the row. The fall-back is
        // the deployment fault, because the only way here without `cannotLook` is the degraded
        // search `CANNOT_LOOK` describes, and that is an operator's to fix.
        return {
          kind: looked.cannotLook ?? 'unavailable',
          runId: run.run,
          detail: looked.detail ?? CANNOT_LOOK,
        }
      case 'answer':
        return this.answerFor(run, input.prompt)
      case 'return-pages':
        // The PAGES and not the hits: a `SearchHit` carries a truncated snippet, and returning that
        // as "the existing documentation" would satisfy `UC-DOCAG-2`'s first scenario in form and
        // fail it in substance.
        return {
          kind: 'documented',
          runId: run.run,
          summary: looked.summary,
          pages: looked.pages,
          followUp: FURTHER_CHANGES,
        }
      case 'not-found':
        return {
          kind: 'not-found',
          runId: run.run,
          // `read` and not `looked`: `aboutSystem` narrows the hits along with the pages, so the
          // narrowed result can no longer tell a search that found nothing from one whose pages
          // were all dropped, which is exactly the distinction this line is here to make.
          detail: read.result.hits.length > 0 ? NOTHING_MATCHED : NOT_DOCUMENTED,
          followUp: FURTHER_CHANGES,
        }
      case 'analyze-code':
        return this.analyzeCode(run, input, topic, looked, system)
      case 'report-then-draft':
        return this.removal(run, input, topic, looked, system)
      case 'draft':
        return this.drafted(run, input, step, topic, looked, system)
    }
  }

  // The `analyze-code` row: the code is the only material, so a reading that does not happen or
  // reports absence ends the row.
  private async analyzeCode(
    run: RunRecord,
    input: DocAgentRequest,
    topic: string,
    looked: Looked,
    system: string | undefined,
  ): Promise<DocAgentOutcome> {
    // `looked.pages` IS EMPTY HERE, always, and that is the row rather than an oversight: this
    // step is reached only on `not-documented`, and each of the three ways to reach it leaves
    // no page behind. `coverageOf` answers it for an undegraded search with no hit at all,
    // `look` when the relevance round kept none of the pages the search returned, and
    // `aboutSystem` when the ones it kept describe another system. So there is no page to carry
    // a code-path record. The analysis therefore goes out with no repository named,
    // `repositoriesOf` falls back to every configured root, and it reports that fall-back on
    // `fellBack` rather than implying a targeted read.
    //
    // That fall-back IS "the repositories that hold the topic" for this scenario, WHILE NOBODY
    // HAS NAMED ONE. The knowledge base is what records where a topic lives, this row is the
    // one where it records nothing, and reading every repository the deployment was pointed at
    // is the only honest answer left: narrowing it out of the prompt would be the invention
    // `placeOf` refuses to make about a layer. A page written from this analysis carries its
    // own code-path record afterwards, so the second request about the topic is the targeted
    // one.
    //
    // A SETTLED SYSTEM IS NOT THAT INVENTION, and it is the one input that lifts the fall-back
    // here: the person was asked which system they meant and answered (`UC-DOCAG-3`), so the
    // scope comes from them rather than from a reading of their words. `codeNotes` turns it
    // into the one repository the analysis reads.
    //
    // `input.prompt` and not `run.userPrompt`, which are now one text: `request` resolves the
    // effective prompt before anything reads it, so a run and the call that continues it can no
    // longer send the search one request and the analysis another.
    const notes = await this.codeNotes(input.prompt, looked.pages, system)
    // The two ways a reading does not happen, carried through as they came. `unavailable` is a
    // binding an operator has to see to; `model-gave-up` is the analysis having been attempted
    // and the model not delivering, which the person who asked can simply ask for again. Both
    // end the row, because the notes are the only material it has.
    if (notes.kind === 'unavailable' || notes.kind === 'model-gave-up') {
      return { kind: notes.kind, runId: run.run, detail: notes.detail }
    }
    // AN ANALYSIS THAT REPORTS ABSENCE IS AN ANSWER AND NEVER MATERIAL. `CODE_ANALYSIS_SYSTEM`
    // asks the model to say plainly when a repository does not hold the topic, and this row
    // used to feed that sentence into the authoring step: the knowledge base holds nothing, the
    // code holds nothing, and the person was handed a drafted page whose subject was the
    // absence. It ends where `not-found` ends instead, with the same question about further
    // changes, and it ends BEFORE `draft` opens a chain, so no workspace is cloned for it.
    if (notes.kind === 'not-in-code') {
      return {
        kind: 'not-found',
        runId: run.run,
        detail: notes.detail,
        followUp: FURTHER_CHANGES,
      }
    }
    return this.draft(run, input, {
      topic,
      direction: 'add',
      material: 'user-supplied',
      pages: looked.pages,
      notes: notes.notes,
      ...(system === undefined ? {} : { system }),
    })
  }

  // The `draft` row: the pages are the material, and the code is read on top of them when asked or
  // when the pages record where the topic lives.
  private async drafted(
    run: RunRecord,
    input: DocAgentRequest,
    step: Extract<RouteStep, { kind: 'draft' }>,
    topic: string,
    looked: Looked,
    system: string | undefined,
  ): Promise<DocAgentOutcome> {
    // THE EXPANSION ROW READS THE CODE. A person who calls a page too thin is asking for the
    // part that is missing, and the pages in hand are by definition the part that is not: until
    // this call existed, the one row meant to close a documented gap could only rearrange the
    // text it had already been shown, and the person who asked got the same page back in other
    // words. MEASURED against the running deployment, twice.
    //
    // ONLY WHERE THE PAGES SAY WHERE THE TOPIC LIVES, and that is the difference from the
    // analyze-code row above. With nothing recorded, `repositoriesOf` falls back to every
    // configured root and the analysis is one workspace run per repository; that row pays it
    // because notes are its only material, while this row already holds pages and would be
    // spending an estate-wide read on every "this is too thin". So this is the targeted read
    // the row above promises for "the second request about the topic", arriving on the request
    // that has a record to be targeted by.
    //
    // AND ONLY WHERE THE USER SUPPLIED NOTHING, which is `UC-DOCAG-2`'s third scenario in the
    // words of its own title: the code analysis runs only when the user supplies no
    // information. A person who hands over the missing part has already answered the question
    // the analysis would ask.
    //
    // UNLESS THE PERSON ASKED, which is what `needsCodeAnalysis` is and the one thing that
    // overrides both conditions above. Neither of them is a rule about what may be read: they
    // are this row declining to spend an unasked-for analysis on a request that already holds
    // its material. A caller who sets the flag has asked for it, and the pages recording
    // nothing is precisely the case where a person who knows the page is thin cannot get the
    // missing part looked up any other way. The route that carries it is the same field the
    // feedback lane takes, so "the page is too thin, go and read the code" is one request
    // rather than a draft plus a round of feedback about it.
    const asked = input.needsCodeAnalysis === true
    const recorded = recordedCodePaths(looked.pages, system).length > 0
    const read =
      step.direction === 'add' &&
      step.material === 'existing-pages' &&
      (asked || (input.supplied === undefined && recorded))
        ? await this.codeNotes(input.prompt, looked.pages, system)
        : undefined
    // NEITHER REFUSAL ENDS THIS ROW, and that is the other difference from the analyze-code
    // row. The pages ARE material here, so a deployment that cannot read code and a repository
    // that does not hold the topic both leave exactly the draft this row wrote before it read
    // any code. Logged rather than swallowed, because "the code was not read" is the one fact
    // the draft itself cannot show.
    if (read !== undefined && read.kind !== 'analyzed') {
      this.logger.warn(
        'the code was not read for this addition, so the draft is written from the existing ' +
          `pages alone: ${read.detail}`,
      )
    }
    return this.draft(run, input, {
      topic,
      direction: step.direction,
      material: step.material,
      pages: looked.pages,
      ...(read?.kind === 'analyzed' ? { notes: read.notes } : {}),
      ...(system === undefined ? {} : { system }),
      // THE ADDITION IS BESIDE SOMETHING, and this is what says so. The table can send an
      // addition here although a page in hand cannot be edited, which is the placement half of
      // the ruling: the work goes into a wiki this path holds rather than being refused. What
      // it must not become is the copy that was measured, so the prompt has the foreign pages
      // under a rule that says link rather than repeat, and the outcome carries this beside the
      // draft.
      //
      // ON "THERE IS A FOREIGN PAGE" and no longer on "nothing here is editable", which was the
      // wrong question by exactly the mixed set. `editable` is a `some()`, so one page of this
      // wiki beside three of another source made the whole request editable, the addition was
      // drafted with no word about the three, and the person read a draft that stands beside
      // documentation nothing named. The prompt already renders the two kinds of page apart, so
      // it was only the outcome that stayed silent.
      ...(foreignPages(looked.pages).length === 0
        ? {}
        : { elsewhere: elsewhereOf(ADDITION_BESIDE, looked.pages) }),
    })
  }

  // The change that has to be made in another source, as the person reads it. The pages travel as
  // data beside the sentence, because a person told to go and edit a page needs the page: `detail`
  // is what a caller that only prints text is owed, and `pages` is what a front end renders as a
  // link (`DocumentedElsewhere`).
  private notEditable(run: RunRecord, pages: readonly AgentPage[]): DocAgentOutcome {
    return { kind: 'not-editable', runId: run.run, ...elsewhereOf(NOTHING_EDITABLE, pages) }
  }

  // A removal is TWO calls, and the report is what the first one returns instead of a draft
  // (`UC-DOCAG-5`). The locations come from `locationsOf` and not from the ranked search: a copy of
  // the same rule can rank below the cut, and a removal that saw only the hits would end the
  // knowledge in one place and leave it standing in the other.
  private async removal(
    run: RunRecord,
    input: DocAgentRequest,
    topic: string,
    looked: Looked,
    // The system the person settled on, travelling to the authoring prompt of the second call. The
    // pages above are already narrowed to it (`aboutSystem`), so this is the NAME and not a second
    // narrowing: a removal prompt that carries the material of one system and names none invites a
    // piece against a page of another.
    system?: string,
  ): Promise<DocAgentOutcome> {
    // WHAT THIS REMOVAL COULD EDIT, decided before the report and before any model call of this
    // lane. `AgentPage.target` is the (wiki, page path) pair a draft would be written against, and
    // its absence is a normal answer rather than a failure (`pages.ts`): a hit can name a
    // Confluence document, and until a source reader ingests a wiki it is absent for EVERY
    // page a live deployment returns. A removal is made out of exactly these pages, so a plan with
    // none of them carrying a target is a removal with nothing to remove.
    //
    // Carrying them on was two defects at once. `change-set-prompt.ts` renders a page without a
    // target as its DOCUMENT ID under a prompt that says every path is relative to the wiki root,
    // so the model was shown `gitlab:...` where a page path belongs and named it back; and the
    // clone then holds no such page, so the apply refused it one call later. MEASURED against the
    // running backend: the acknowledged second call of a removal answered 500, after the person had
    // already read a ramifications report and acknowledged it.
    //
    // `not-editable` and deliberately not `not-found`: the knowledge base DOES document the topic,
    // and what is missing is an editable copy of it in a wiki this agent works in. Answering
    // `not-found` would tell the person their documentation does not exist.
    //
    // THE TABLE ANSWERS THIS FIRST NOW. `routeRequest` sends a removal over unreachable pages to
    // the `not-editable` step and never here, so this branch is the floor under a narrowing rather
    // than the decision: what the filter below is FOR is a mixed set, where some pages of the topic
    // are this wiki's and some are not. It stays because the alternative to a floor is drafting a
    // removal from an empty page list, which is a model asked to cut lines it was never shown.
    const editable = looked.pages.filter((page) => page.target !== undefined)
    if (editable.length === 0) {
      return this.notEditable(run, looked.pages)
    }

    // The stored report wins, because the id names WHAT THE PERSON SAW. Re-reporting on the second
    // call would mint a new id over a new model answer, and the acknowledgement of the report they
    // read would never match again.
    const report =
      run.report ??
      (await (async () => {
        // THE HITS THE RELEVANCE ROUND KEPT, and not every hit the search returned. `look` narrows
        // the pages and leaves `result.hits` whole on purpose, because `proceed` needs the wider
        // list to tell a search that found nothing from one whose pages were all dropped; this
        // report does not, and reading the wider list here made the two halves of the prompt
        // disagree. The locations came off the raw hits while the texts came off the narrowed
        // pages, so a page the harness itself had judged to be about something else was listed
        // under "every location that holds it" with "(the text of this location was not read)"
        // under it. MEASURED against the running deployment, in both rendered reports: one
        // unverified line, and a person sent to open a page this agent had already read and
        // discarded.
        //
        // It is the rule `aboutSystem` states for the same pair one step earlier: the hits are
        // narrowed with the pages so the two cannot disagree, because a report naming a page the
        // draft will not touch reports a consequence nobody accepted. The corpus pass underneath is
        // untouched, and it is the one that still finds a copy nothing ranked.
        const kept = new Set(looked.pages.map((page) => page.documentId))
        const locations = locationsOf(
          looked.result.hits.filter((hit) => kept.has(hit.via.documentId)),
          await this.corpus.pages(this.workingWikis()),
          topic,
        )
        const raw = await this.say(
          RAMIFICATIONS_SYSTEM,
          renderRamifications({
            topic,
            userPrompt: input.prompt,
            locations,
            texts: looked.pages.map((page) => ({
              documentId: page.documentId,
              content: page.content,
            })),
          }),
        )
        const read = readRamifications({ topic, locations, raw })
        await this.runs.holdReport(run.run, read)
        return read
      })())

    const step = removalStep(report, input.acknowledgedReport)
    if (step.kind === 'report') {
      return { kind: 'ramifications', runId: run.run, report: step.report }
    }
    return this.draft(run, input, {
      topic,
      direction: 'remove',
      material: 'existing-pages',
      // The EDITABLE pages and not everything the search returned, for the reason above: a page the
      // prompt can only name by its document id is a page the model cannot remove a line from, and
      // showing it invites a piece nothing can apply.
      pages: editable,
      removal: step.removal,
      ...(system === undefined ? {} : { system }),
      // AND THE HALF IT CANNOT REACH IS NAMED, which is what a mixed set owes the person. The
      // filter above is silent by design: the model is shown only the pages it can cut lines from,
      // so a removal over one page of this wiki and one of another source ends the topic in the
      // first and leaves it standing in the second, and the answer said nothing about the second at
      // all. A person who asked for something to be removed and is told it was removed has to be
      // told where it still stands, or they believe it is gone.
      ...(editable.length === looked.pages.length
        ? {}
        : { elsewhere: elsewhereOf(REMOVAL_LEAVES_ELSEWHERE, looked.pages) }),
    })
  }
}
