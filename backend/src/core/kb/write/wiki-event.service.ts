import { Inject, Injectable, Logger } from '@nestjs/common'
import { AuditStore } from '../../audit/audit.store'
import { RefreshQueue } from '../refresh-queue'
import { checkLandedPage, type ReportedFinding } from './event-checks'
import { KNOWLEDGE_CACHE } from './knowledge-cache.port'
import { GENERAL_WIKI } from './layer'
import { comparableWikis, WRITE_CORPUS, type WriteCorpusPort } from './write-corpus'
import type { CorpusPage, KnowledgeCachePort, WikiPageEvent } from './write-shapes'

import { errorMessage } from '../../util/error-message'
// The impure half of D7 (WP-39.6): everything the second run of `UC-KNOW-22` has to DO, with the
// judgement itself left in `event-checks.ts` as pure functions.
//
// Its first scenario is the whole of the sequence below: "Given a create, an update or a delete of a
// wiki page / When the platform fires the event / Then the harness re-indexes the search / And the
// harness invalidates the injection and guideline caches"
// (know-knowledge-and-context-architecture.md:651-656). The checks are the same use-case's third and
// fourth scenarios, and the corpus is explicit that this run is the backstop and not the gate
// (`:644-645`): nothing here refuses anything, because the write has already landed.
//
// Which means the ONLY way this service can fail is by producing a report nobody reads. That is the
// failure the corpus names about the record itself, "Without the record the drift job returns almost
// nothing, and the empty list reads as no drift" (`:646-648`), and it is why the findings are logged
// here rather than only returned: the caller is a webhook route that answers the platform before this
// runs (`kb-events.controller.ts`), so a return value alone reaches nobody at all.

// The injection token for the options, a symbol whose description is its own name so a Nest resolution
// error reads as `Nest can't resolve WIKI_EVENT_OPTIONS` (the reason `doc-review.port.ts:9-11` gives).
export const WIKI_EVENT_OPTIONS = Symbol('WIKI_EVENT_OPTIONS')

// The audited action, as one constant so the row this service writes and every reader of the audit
// trail spell it the same way. `kb.refresh` (`kb-api/kb-api.module.ts:42`) is the naming this axis already
// uses.
export const WIKI_EVENT_ACTION = 'kb.wiki-event'

// The principal an unattended sweep acts as. There is no human here: the wiki platform is the caller,
// so the service carries its own system identity, exactly as `SWEEP_IDENTITY`
// (`workflow/triggers/sweep.service.ts:47`) does for the same reason. Attributing this row to a person
// would be a false statement about a colleague in a permanent record.
export const WIKI_EVENT_ACTOR = 'kb-wiki-event-bot'

// The setting the receipt secret comes from, named in the refusal because the reader of that sentence
// is an operator who has to set something. It is the same secret the writer signs receipts with
// (`gitlab-wiki-writer.ts:101`), and it has to be: a receipt verified under a different secret than it
// was signed with is not a weaker check, it is one that fails on every authorized write.
const GRANT_SECRET_SETTING = 'KB_WRITE_GRANT_SECRET'

export interface WikiEventOptions {
  // Optional, because a deployment can genuinely be without it, and what happens then is the point of
  // `notConfigured` below rather than something to make unrepresentable.
  receiptSecret?: string
  // How THIS DEPLOYMENT addresses the general wiki, which is the second wiki the duplicate check
  // compares a landed page against (`write-corpus.ts:comparableWikis`). Absent falls back to
  // `GENERAL_WIKI`, and the fallback is a bare wiki NAME while a deployment addresses a wiki by its
  // path with namespace, so a deployment whose general wiki is not literally called `general-wiki`
  // has to set `KB_WRITE_GENERAL_WIKI`; until it does, the cross-wiki read finds nothing. It is an
  // option rather than a read of the constant for exactly that reason: comparing the constant
  // against a namespaced runtime wiki would read an empty corpus and look like it worked.
  //
  // The SAME value the gate gets, handed to both from one place (`kb-write.module.ts`). Two answers
  // here would mean the backstop compared a landed page against a corpus the gate never saw, and the
  // corpus is explicit that this run is "the backstop and not the gate"
  // (know-knowledge-and-context-architecture.md:644-645) rather than a second opinion.
  generalWiki?: string
  // The directories this deployment reads code out of (`CODE_SEARCH_ROOTS`), for the repository half
  // of the code-path check (`checks/code-path-record.ts`).
  //
  // The SAME value the gate gets, handed to both from one place (`kb-write.module.ts`). That used to be
  // about the two runs of one BLOCKING check agreeing, and it is not any more: the repository half
  // refuses nothing anywhere since the developer's ruling of 2026-09-17, so a backstop handed no
  // estate now clears a record no gate would have refused either. What one estate still buys is that
  // the two places a person can meet this remark, the audit row of an authorize and the report on a
  // landed page, name the same repositories as foreign.
  //
  // Optional, and absent means the same as empty, exactly as it does on the gate and on the check: a
  // deployment with no root configured knows no repository rather than knowing that every recorded
  // one is wrong, so the check resolves nothing and reports nothing.
  codeRoots?: readonly string[]
  // The repository names an operator has looked at and accepted as genuinely foreign, so the remark
  // about them stops repeating. The SAME list the gate gets, from the same place, for the reason
  // above: an excuse that held in one of the two reports and not in the other would be an operator
  // who silenced a page and keeps hearing about it.
  //
  // The rule it turns into, and what it deliberately cannot do, is written down once at
  // `checks/run-checks.ts`'s `excusedRepositories`.
  excusedRepositories?: readonly string[]
  // No layer table here on purpose. A page's layer is derived by the reader that assembles the page
  // (`write-corpus.ts`), so the landed page and the corpus it is compared against are classified by
  // ONE table. A copy of the table on this service would be a second answer to the same question,
  // and the backstop would then judge a page in a layer the chain never put it in.
}

@Injectable()
export class WikiEventService {
  private readonly logger = new Logger(WikiEventService.name)

  constructor(
    private readonly refresh: RefreshQueue,
    @Inject(KNOWLEDGE_CACHE) private readonly cache: KnowledgeCachePort,
    // THE SAME READER THE DRAFT CHAIN USES (`WriteGateService` takes this very port), and this
    // service holds no
    // `KbStore` of its own any more. It used to, and it assembled the pages it read itself: the two
    // assemblies disagreed about whether a stored page still carries its own front matter, so one
    // stored page declared its copy state and its code-path record to the chain and declared nothing
    // to the backstop. The corpus says the event checks are "the backstop and not the gate"
    // (know-knowledge-and-context-architecture.md:644-645) rather than a second opinion, and that
    // only holds while both runs judge the same page, which is what one reader guarantees.
    @Inject(WRITE_CORPUS) private readonly corpus: WriteCorpusPort,
    private readonly audit: AuditStore,
    @Inject(WIKI_EVENT_OPTIONS) private readonly options: WikiEventOptions,
  ) {}

  /**
   * Handles one wiki page event: re-index, invalidate, check what landed, record, report.
   *
   * The order is the scenario's order and it is asserted. The re-index goes first because it is the
   * thing the wiki is waiting for; the checks read the store through the corpus reader as it stands,
   * which for a brand-new page can still be a store that does not hold it yet.
   * `RefreshQueue.trigger` schedules and coalesces
   * (`refresh-queue.ts:38-44`) and cannot be awaited to completion, so this is a real limit rather
   * than an oversight: a page the store has not caught up with is checked for a bypass, which is what
   * its commit message can answer on its own, and its content is checked on the next event that
   * touches it. Reading before the re-index would have exactly the same limit and delay the re-index
   * as well.
   */
  async handle(event: WikiPageEvent): Promise<ReportedFinding[]> {
    // "Then the harness re-indexes the search" (`:655`). The queue is the anti-spike instrument, so
    // one event per page edit costs one coalesced ingest rather than one scan.
    this.refresh.trigger()

    // "And the harness invalidates the injection and guideline caches" (`:656`). Both, always, and
    // without asking which layer the page is in: a page can MOVE between layers, and the cache that
    // still holds it under its old layer is the one that would serve a rule after it stopped being
    // one. Neither cache exists yet, which is why this is a port (`knowledge-cache.port.ts:1-13`).
    await this.cache.invalidateInjection(event.wiki, event.page)
    await this.cache.invalidateGuidelines(event.wiki, event.page)

    // The check phase reads the store, and a store that is unavailable or mid-ingest rejects. That
    // rejection used to leave `handle` before the audit row was appended — and the row and the
    // per-finding log lines are the ONLY reporting this service has: the controller has already
    // answered the platform and its own `.catch` writes one generic warn. A store hiccup therefore
    // deleted the record that the event happened at all, which is the failure this file's header
    // names. The row is written either way now, and the error still leaves this method so the
    // caller sees what it always saw.
    let findings: ReportedFinding[]
    try {
      findings = await this.findings(event)
    } catch (err) {
      const reason = errorMessage(err)
      // `error`, not `denied` and not `ok`: both of those state something about the PAGE, and
      // nothing was learned about the page. `AuditOutcome` has the member for exactly this.
      this.audit.append({
        actor: WIKI_EVENT_ACTOR,
        action: WIKI_EVENT_ACTION,
        target: `${event.wiki}/${event.page}`,
        outcome: 'error',
        axis: 'connector',
        detail: { ...detailOf([]), error: reason },
      })
      this.logger.warn(`wiki event checks failed on ${event.wiki}/${event.page}: ${reason}`)
      throw err
    }

    // ONE row per event, whatever the findings, because the row is a record that the event was
    // handled. `denied` for a BLOCKING finding follows `admission.ts:64`: this service refuses
    // nothing, and `denied` is the audit vocabulary for "the thing that was checked did not pass".
    //
    // **Read off the remark tag and never off the length, and that is a fix rather than a tidy-up.**
    // A remark is a finding the draft chain would have written the page anyway, so a row saying
    // `denied` over one is a false statement about a page nothing objected to. It is also permanent:
    // a page that truthfully names a foreign repository produces the identical remark on every event
    // that touches it, so the `denied` rows would accumulate forever until nobody reads them, which
    // is the outcome plan decision 6 refuses (see the head of `event-checks.ts`).
    this.audit.append({
      actor: WIKI_EVENT_ACTOR,
      action: WIKI_EVENT_ACTION,
      target: `${event.wiki}/${event.page}`,
      outcome: findings.some(isBlocking) ? 'denied' : 'ok',
      // The connector axis: no agent run caused this, the wiki platform did, so there is no
      // attribution to carry and none is invented.
      axis: 'connector',
      detail: detailOf(findings),
    })

    // One line per finding, because this list is the report. The log carries the finding's detail and
    // the audit row does not, and that asymmetry is deliberate: a detail quotes the page's own
    // declaration back at the reader (`checks/copy-state.ts:80-84` interpolates the origin), the log
    // is read by an operator who can already read the wiki, and the audit row is durable and served
    // over HTTP (`core/audit/audit-detail.ts`).
    //
    // Warn for a blocking finding and the ordinary level for a remark. A remark is true, repeats on
    // every event of that page and asks nobody to do anything, and a warning that is none of an
    // operator's business is how a log stops being read.
    for (const finding of findings) {
      const line = `${finding.check} on ${event.wiki}/${finding.page}: ${finding.detail}`
      if (isBlocking(finding)) {
        this.logger.warn(line)
      } else {
        this.logger.log(line)
      }
    }

    return findings
  }

  private async findings(event: WikiPageEvent): Promise<ReportedFinding[]> {
    const receiptSecret = this.options.receiptSecret
    if (!receiptSecret) {
      return [notConfigured(event)]
    }

    const landed = await this.landedPage(event)
    return checkLandedPage({
      event,
      landed,
      // The corpus is read only when there is a page to compare, since the duplicate check is its only
      // consumer. It includes the landed page itself, which is correct rather than tolerated: the
      // check skips a page against itself by (wiki, path) (`checks/literal-duplicate.ts:114-116`), and
      // one reader builds both sides, so the pair matches.
      //
      // TWO WIKIS, and the same two the gate reads: the page's own and the general one
      // (`write-corpus.ts:comparableWikis`). This run has to see the corpus the gate saw or it
      // would clear a landed page the gate would have refused, which is the one thing a backstop
      // may not do (`know-knowledge-and-context-architecture.md:644-645`). The default is the bare
      // `GENERAL_WIKI` name, so a deployment that addresses its general wiki by a namespaced path
      // sets `KB_WRITE_GENERAL_WIKI`; see the option.
      corpus: landed
        ? await this.corpus.pages(comparableWikis(event.wiki, this.generalWiki()))
        : [],
      receiptSecret,
      // The configured estate, and the same one the gate is handed (see the option). Passed whether
      // or not anything is configured, because undefined and empty are one state to the check: what
      // it may never be given here is a different estate from the one the draft chain ran with.
      codeRoots: this.options.codeRoots,
      excusedRepositories: this.options.excusedRepositories,
    })
  }

  // The page the event names, or undefined when there is nothing to read. Two absences, and only the
  // first one is this service's own: a DELETE has no page left by definition, so it is not even asked
  // for. The other two, a page the store does not hold yet and a page the store holds as tombstoned,
  // are the reader's answer (`write-corpus.ts:page`), which is where they belong now that one reader
  // serves both runs.
  //
  // The bypass check runs on all of them, which is the half of this run that needs no page at all: a
  // raw create must not go unreported just because the re-index has not caught up (the queue only
  // schedules, `refresh-queue.ts:38-44`).
  // The configured general wiki, or the constant. Read through one accessor rather than at the call
  // site, so the fallback is written once: two `?? GENERAL_WIKI` expressions in one service are two
  // places to forget one, and the direction they fail in is a corpus that quietly omits a wiki.
  private generalWiki(): string {
    return this.options.generalWiki ?? GENERAL_WIKI
  }

  private async landedPage(event: WikiPageEvent): Promise<CorpusPage | undefined> {
    if (event.kind === 'delete') {
      return undefined
    }
    return this.corpus.page(event.wiki, event.page)
  }
}

// The one finding a deployment without a receipt secret gets, and it names the deployment rather than
// the page.
//
// Failing quiet here is the hole this closes, and it is not the usual one. With no secret,
// `verifyWriteReceipt` refuses every receipt (`write-grant.ts:125`), so running the checks anyway
// would report EVERY page as a bypass, and skipping the bypass check would report none. A missing
// secret would then look either like a wiki nobody has ever edited raw or like one where everything
// is a raw edit, and both readings are false. So the report says the one true thing: this deployment
// cannot tell an authorized write from a bypass. It is the only finding, because a list of page
// findings underneath it would bury the sentence that explains why the list means nothing.
// Untagged, so it counts as blocking and the row reads `denied`: a deployment that cannot tell an
// authorized write from a raw one has not checked this page at all, which is the one state that must
// not answer `ok`.
function notConfigured(event: WikiPageEvent): ReportedFinding {
  return {
    check: 'bypass',
    page: event.page,
    detail:
      `bypass detection is not configured on this deployment, so no landed page can be checked ` +
      `against the write gate: set ${GRANT_SECRET_SETTING}`,
  }
}

// Only the discriminating facts reach the record: the check that fired, never the finding's detail and
// never the page's content. Same rule and same reason as `admission.ts:79-81`, with one addition that
// is specific to this row: a finding's detail quotes the page's own declaration, and the audit detail
// is durable and served over an HTTP surface.
//
// The count is carried alongside the names because the names are deduplicated: one page can produce
// two findings of one check (a record that is both unreadable and absent), and a row whose list is
// shorter than its count would read as a row that lost something.
//
// The two counts are split for the reason the outcome is: `findings: 1` next to `outcome: ok` reads
// as a row that lost its verdict, while `blocking: 0, remarks: 1` says what actually happened. The
// total stays, because every existing reader of this row asks for it.
function detailOf(findings: ReportedFinding[]): Record<string, unknown> {
  return {
    findings: findings.length,
    blocking: findings.filter(isBlocking).length,
    remarks: findings.length - findings.filter(isBlocking).length,
    checks: [...new Set(findings.map((f) => f.check))],
  }
}

// One reading of the tag, used by the outcome, the log level and the counts alike. Three comparisons
// would be three places to spell it and two to get wrong, and the direction a typo fails in there is
// a report that answers `ok` to everything.
function isBlocking(finding: ReportedFinding): boolean {
  return finding.remark !== true
}
