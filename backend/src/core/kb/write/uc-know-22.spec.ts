import { Logger } from '@nestjs/common'
import { ucScenario } from '../../testing/uc-scenario'
import { AuditStore } from '../../audit/audit.store'
import { InMemoryKbStore } from '../in-memory-kb-store'
import type { IngestionReport } from '../kb-ingestor'
import type { KbChunk, KbDocument } from '../kb-shape'
import { RefreshQueue } from '../refresh-queue'
import { InMemoryDraftStore } from './draft-store'
import { WikiEventService } from './wiki-event.service'
import { KbStoreWriteCorpus, wikiDocumentId } from './write-corpus'
import { WriteGateService } from './write-gate.service'
import { GRANT_TRAILER, grantTrailerLine, writeReceipt } from './write-grant'
import type {
  DocReviewPort,
  DocReviewRequest,
  Draft,
  EventFinding,
  KnowledgeCachePort,
  ReviewVerdict,
  WikiPageEvent,
  WikiWriteOutcome,
  WikiWriteRequest,
  WikiWriterPort,
  WorkspaceMaterial,
  WriteWorkspace,
  WriteWorkspacePort,
} from './write-shapes'

// The claims of `UC-KNOW-22` (WP-39.6, D11): "The mechanical checks run twice, and the second run is
// the only one that sees a bypass" (know-knowledge-and-context-architecture.md:637-675).
//
// **The honest limit, first, because a green claim here must not be read as more than it is: no source
// reader ingests a wiki yet.** The store holds `gitlab:`, `confluence:` and `erpnext:`
// documents, so in a real deployment today the corpus of a wiki is empty and nothing puts a landed
// wiki page into it (`write-corpus.ts` records the same limit at the seam). These four claims
// therefore run over a STORE FIXTURE: wiki pages are upserted into `InMemoryKbStore` by hand, which is
// exactly what the plan says an honest claim looks like here (section 6). What is proven is the
// harness's behaviour on an event and inside the chain, not that a wiki corpus is running anywhere.
//
// Everything else is the real code: the real `WikiEventService`, the real `KbStoreWriteCorpus` over a
// real store, the real `checkLandedPage` behind it, the real `WriteGateService` and the real
// `InMemoryDraftStore`. Two things are fakes and each is the assertion of a claim rather than a
// convenience: the knowledge cache, because the caches themselves belong to `WP-39.7` and the scenario
// asserts the CALL, and the wiki writer, because "the checks block the draft" is a statement about a
// writer that was never reached.

const WIKI = 'general-wiki'
// A second wiki, to mint a receipt that is perfectly valid somewhere else. A chain is bound to one
// wiki (plan 5.1 point 4), and the trailer is public to anyone who can read a wiki's git history (plan
// decision 3), so a receipt lifted out of one history and pasted into another is the realistic forgery.
const OTHER_WIKI = 'workbench-demo/sampleapp-wiki'
const SECRET = 'a-server-side-receipt-secret'
// The draft id a receipt names. Opaque on purpose: it is the content hash over `(wiki, base, patch)`,
// so it identifies a write without describing it (`write-grant.ts`).
const DRAFT = 'a1b2c3d4e5f6'
// An L3 guideline page, so it owes a code-path record: "Every write path to L2, L3 and L5 owes that
// record" (`know-knowledge-and-context-architecture.md:646-648`), and L3 is what `layer.ts` derives
// for anything under `guidelines/` in any wiki.
const PAGE = 'guidelines/node.md'
// A mirrored page, and the only exemption the backstop has.
const MIRRORED_PAGE = 'guidelines/mirrored-security.md'
const RECORD = { codePaths: [{ repo: 'ai-workbench', glob: 'backend/src/**' }] }
const INGESTED_AT = '2026-09-09T10:00:01.000Z'

// One sentence per page, each different from the other, so the duplicate check of `UC-KNOW-28` has
// nothing to say about this fixture and every finding below belongs to the check it names.
const bodyOf = (page: string): string =>
  `the page at ${page} states one rule and the reasoning that produced it`

// ---------------------------------------------------------------------------------------------
// The store fixture: wiki pages as the ingest path would hold them
// ---------------------------------------------------------------------------------------------

function chunkOf(documentId: string, ordinal: number, content: string): KbChunk {
  return {
    id: `${documentId}#${ordinal}`,
    documentId,
    anchor: 'Rule',
    ordinal,
    content,
    tokens: [],
    embedding: [],
  }
}

// The front matter is carried on `facts` and NOT in the chunks, because that is what the ingest path
// does: it strips the block out and parses it once (`kb-shape.ts` on `KbDocument.facts`). The corpus
// reader renders it back before any check reads the page, and a fixture that put the block into a
// chunk instead would be testing a page shape the store never holds.
//
// `source: 'gitlab'` rather than a wiki source, because there is no wiki reader to name: see the limit
// at the top of this file. The id prefix is what marks a wiki page, and it is built through
// `wikiDocumentId` so this fixture cannot spell it differently than the reader parses it.
function documentOf(page: string, facts?: KbDocument['facts']): KbDocument {
  const id = wikiDocumentId(WIKI, page)
  return {
    id,
    source: 'gitlab',
    url: `https://gitlab.example.com/${id}`,
    title: { de: page, en: page, zh: page },
    sourceLang: 'en',
    contentHash: id,
    sourceLastModified: '2026-09-09T10:00:00.000Z',
    ingestedAt: INGESTED_AT,
    tombstoned: false,
    chunks: [chunkOf(id, 0, `# ${page}`), chunkOf(id, 1, bodyOf(page))],
    facts,
  }
}

// A commit message the way the writer leaves it: the receipt as a git trailer (plan decision 3). The
// receipt is signed over the page as well as the wiki, so the page is a parameter here: a message
// minted for another page is a laundered one, which the fourth scenario below asserts.
function authorizedMessage(wiki = WIKI, page = PAGE): string {
  return `docs(wiki): update a page\n\n${grantTrailerLine(
    writeReceipt(wiki, page, DRAFT, SECRET),
  )}\n`
}

function eventOf(over: Partial<WikiPageEvent> = {}): WikiPageEvent {
  return {
    wiki: WIKI,
    page: PAGE,
    kind: 'update',
    commit: 'f00dfeed',
    message: authorizedMessage(),
    ...over,
  }
}

// ---------------------------------------------------------------------------------------------
// The event harness (D7), for the first, third and fourth scenario
// ---------------------------------------------------------------------------------------------

interface EventHarness {
  service: WikiEventService
  store: InMemoryKbStore
  steps: string[]
  invalidated: { injection: string[]; guidelines: string[] }
}

function eventHarness(): EventHarness {
  const steps: string[] = []
  const invalidated: { injection: string[]; guidelines: string[] } = {
    injection: [],
    guidelines: [],
  }
  const store = new InMemoryKbStore()

  // The REAL queue, with its `trigger` recorded rather than replaced by a different object. The job
  // itself is never expected to run: `trigger` schedules through a microtask (`refresh-queue.ts`), so
  // letting it run would make an assertion depend on microtask timing rather than on the event.
  const queue = new RefreshQueue(async (): Promise<IngestionReport> => ({}) as IngestionReport)
  jest.spyOn(queue, 'trigger').mockImplementation(() => {
    steps.push('re-index')
    return { merged: false, status: queue.status() }
  })

  // A RECORDING cache rather than `NoKnowledgeCacheYet`. Neither cache exists yet, both belong to
  // `WP-39.7` (`knowledge-cache.port.ts`), so the honest assertion is that the receiver CALLS the
  // invalidation, which is what the plan asks for in section 6: where a cache does not exist yet, the
  // test asserts the invalidation call on the port rather than pretending a cache is there. The
  // production implementation does nothing and would therefore record nothing, so it cannot answer the
  // scenario, and a spec written against it would be green while nothing was invalidated.
  const cache: KnowledgeCachePort = {
    async invalidateInjection(wiki: string, page: string): Promise<void> {
      steps.push('invalidate-injection')
      invalidated.injection.push(`${wiki}/${page}`)
    },
    async invalidateGuidelines(wiki: string, page: string): Promise<void> {
      steps.push('invalidate-guidelines')
      invalidated.guidelines.push(`${wiki}/${page}`)
    },
  }

  // The findings are a REPORT, and the service logs one warn line per finding because a return value
  // alone reaches nobody (`wiki-event.service.ts`). Silenced here so the claim's own output stays
  // readable, and only silenced: the report is asserted through the return value below.
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)

  const service = new WikiEventService(
    queue,
    cache,
    // The real corpus reader over the real store, because a fake port would let these claims pass
    // while the backstop and the draft chain read a stored page two different ways, which is the bug
    // the collapse into one reader fixed (`write-corpus.ts`).
    new KbStoreWriteCorpus(store),
    new AuditStore(),
    { receiptSecret: SECRET },
  )
  return { service, store, steps, invalidated }
}

// ---------------------------------------------------------------------------------------------
// The chain harness (D1, D3, D4), for the second scenario
// ---------------------------------------------------------------------------------------------

const AGENT = 'documentation-agent'
const BASE = '9f1c0d4e2b6a8c7d5e3f1a0b9c8d7e6f5a4b3c2d'
const GRANT_SECRET = 'the-wiki-write-secret'

// An L5 page with NO front matter at all, which is a page that owes a code-path record and carries
// none. L5 rather than a guideline page on purpose: L5 is not a rule layer, so the draft's class is
// FREE (`forced-class.ts`), and the refusal below can therefore only be the mechanical check. On an L3
// page the same draft would also need a human confirmation, and a reader could not tell which of the
// two stopped it.
const RECORDLESS_PAGE = 'notes/retro.md'
const RECORDLESS_LINE = 'the retro notes say what the team changed last week'
const RECORDLESS_CONTENT = ['# Retro', '', RECORDLESS_LINE, ''].join('\n')

// Addition only, so nothing is removed and the class stays free. The hunk counts have to match the
// body exactly or `parseUnifiedDiff` refuses the patch.
const RECORDLESS_PATCH = [
  `diff --git a/${RECORDLESS_PAGE} b/${RECORDLESS_PAGE}`,
  'index 1111111..2222222 100644',
  `--- a/${RECORDLESS_PAGE}`,
  `+++ b/${RECORDLESS_PAGE}`,
  '@@ -1,1 +1,2 @@',
  ' # Retro',
  `+${RECORDLESS_LINE}`,
  '',
].join('\n')

class FakeWorkspace implements WriteWorkspace {
  disposals = 0

  constructor(
    readonly chain: string,
    readonly wiki: string,
    readonly base: string,
    readonly root: string,
    private readonly supply: () => WorkspaceMaterial,
  ) {}

  async material(): Promise<WorkspaceMaterial> {
    return this.supply()
  }

  async refresh(): Promise<{ head: string }> {
    return { head: this.base }
  }

  async dispose(): Promise<void> {
    this.disposals += 1
  }
}

class FakeWorkspacePort implements WriteWorkspacePort {
  material: WorkspaceMaterial = {
    wiki: WIKI,
    base: BASE,
    patch: RECORDLESS_PATCH,
    pages: [{ path: RECORDLESS_PAGE, content: RECORDLESS_CONTENT }],
  }

  async open(wiki: string, chain: string): Promise<WriteWorkspace> {
    return new FakeWorkspace(
      chain,
      wiki,
      BASE,
      `/srv/example-workbench/kb-write/${chain}`,
      () => this.material,
    )
  }
}

// It APPROVES, which is what makes the second claim mean something: the draft is stopped before this
// verdict is ever asked for, so a reviewer that refused would leave it unclear which of the two ended
// the draft.
class FakeDocReview implements DocReviewPort {
  readonly reviewed: string[] = []

  async review({ draft }: DocReviewRequest): Promise<ReviewVerdict> {
    this.reviewed.push(draft.id)
    return { kind: 'approved' }
  }
}

// It would write happily if it were ever called. "Then the checks block the draft" is a statement
// about a writer that never ran, so the fake has to be one that would have succeeded.
class FakeWikiWriter implements WikiWriterPort {
  readonly requests: WikiWriteRequest[] = []

  async write(request: WikiWriteRequest): Promise<WikiWriteOutcome> {
    this.requests.push(request)
    return { kind: 'written', commit: 'c0ffee1', grantId: 'receipt-1' }
  }
}

interface ChainHarness {
  service: WriteGateService
  review: FakeDocReview
  writer: FakeWikiWriter
}

function chainHarness(): ChainHarness {
  const review = new FakeDocReview()
  const writer = new FakeWikiWriter()
  const service = new WriteGateService(
    new InMemoryDraftStore(),
    new FakeWorkspacePort(),
    review,
    writer,
    // The real reader over an empty store, which is what a deployment answers today: no wiki reader
    // exists, so the corpus is empty and the duplicate check finds nothing (see the limit at the top).
    new KbStoreWriteCorpus(new InMemoryKbStore()),
    new AuditStore(),
    { grantSecret: GRANT_SECRET },
  )
  return { service, review, writer }
}

// ---------------------------------------------------------------------------------------------
// The claims
// ---------------------------------------------------------------------------------------------

ucScenario(
  { uc: 'UC-KNOW-22', anchor: '802c5b82', scenario: 'A wiki event re-indexes the store' },
  async () => {
    const h = eventHarness()
    await h.store.upsert(documentOf(PAGE, RECORD))

    // "Given a create, an update or a delete of a wiki page": all three, because the corpus names all
    // three and a receiver that re-indexed on two of them would leave the third invisible. The delete
    // is the one that carries no page to read at all, so it is also the one where a receiver could
    // most easily skip the sequence.
    const reports: EventFinding[][] = []
    for (const kind of ['create', 'update', 'delete'] as const) {
      reports.push(await h.service.handle(eventOf({ kind })))
    }

    // Both halves of the scenario, in the order it states them: "Then the harness re-indexes the
    // search / And the harness invalidates the injection and guideline caches" (:655-656). Recorded
    // into ONE list rather than into three spies, because a test over three spies can only say that
    // each happened, never that the re-index came first.
    const sequence = ['re-index', 'invalidate-injection', 'invalidate-guidelines']
    expect(h.steps).toEqual([...sequence, ...sequence, ...sequence])

    // BOTH caches for every event, and each named the page that changed. Both without asking which
    // layer the page is in, because a page can move between layers and the cache still holding it
    // under its old one is the one that would serve a rule after it stopped being one
    // (`wiki-event.service.ts`).
    const named = [`${WIKI}/${PAGE}`, `${WIKI}/${PAGE}`, `${WIKI}/${PAGE}`]
    expect(h.invalidated.injection).toEqual(named)
    expect(h.invalidated.guidelines).toEqual(named)

    // And the page is a complete, authorized one, so the sequence ran with nothing to report. This is
    // the control the other two event claims need: a backstop that reported every page would satisfy
    // them without seeing anything.
    expect(reports).toEqual([[], [], []])
  },
)

ucScenario(
  {
    uc: 'UC-KNOW-22',
    anchor: '9ec8f015',
    scenario: 'The draft chain blocks a draft that fails a mechanical check',
  },
  async () => {
    // "Given a draft without its code-path record / When the mechanical checks run inside the draft
    // chain / Then the checks block the draft" (:658-662). BLOCK, which is why this runs through the
    // gate and not only through the check: a finding that everybody agreed about and that nothing
    // stopped would be a report, and the corpus is explicit that the chain's run is the gate while the
    // event's run is "the backstop and not the gate" (:644-645).
    const h = chainHarness()
    const { chain } = await h.service.openChain({ wiki: WIKI, actor: AGENT })

    const draft = await draftedIn(h.service, chain, AGENT)

    // The draft is FREE, so nothing but the check can stop it: no removal and no rule layer, hence no
    // forced human confirmation to confuse the refusal with.
    expect(draft.class).toEqual({ kind: 'free' })
    expect(draft.checks).toEqual([
      {
        check: 'code-path-record',
        page: RECORDLESS_PAGE,
        detail: expect.stringContaining('absent'),
      },
    ])

    const authorized = await h.service.authorize({ chain, id: draft.id, actor: AGENT })

    // Blocked, and blocked BY THE CHECK: the refusal names the check and the page, so the agent is
    // sent to the record it did not write rather than to a page it has to search for.
    expect(authorized.kind).toBe('refused')
    expect(authorized.kind === 'refused' ? authorized.refusal : undefined).toEqual({
      kind: 'mechanical-check',
      check: 'code-path-record',
      detail: expect.stringContaining(RECORDLESS_PAGE),
      // One finding, and the refusal says so: the reader learns whether fixing this page ends the
      // matter or whether another check is waiting behind it.
      of: 1,
    })
    // No grant was minted, which is what "blocked" means on this seam: the grant IS the gate verdict
    // (`write-gate.service.ts`), so a refusal that handed one out would be a refusal in name only.
    expect(authorized).not.toHaveProperty('grant')
    // And nothing downstream ran: the writer was never called, and the check refused BEFORE the
    // reviewer was asked, which is the corpus's own order of judgements ("A check that code can run
    // never goes to an agent", :808-811).
    expect(h.writer.requests).toEqual([])
    expect(h.review.reviewed).toEqual([])
  },
)

ucScenario(
  {
    uc: 'UC-KNOW-22',
    anchor: '27caba2d',
    scenario: 'A page that reached the store without the gate is reported',
  },
  async () => {
    // "Given a page that reached the store through a bypass / When the event checks run on what landed
    // / Then the checks report the page" (:664-668). This run is the ONLY one that can see a bypass: a
    // page that never entered the chain leaves no trace in it, which is the whole of the use-case's
    // title.
    //
    // Four shapes, because a commit can fail to evidence its gate in four different ways and a check
    // that caught only the first would report a raw edit as authorized as soon as somebody pasted a
    // plausible-looking trailer.
    const h = eventHarness()
    await h.store.upsert(documentOf(PAGE, RECORD))

    // 1. No trailer at all: the raw wiki editor, which is what the backstop exists for.
    const raw = await h.service.handle(eventOf({ message: 'docs(wiki): fix a typo in the editor' }))
    // 2. A trailer whose signature does not verify. The draft id is public, so this is the forgery
    //    anybody who can read the wiki's history can attempt.
    const forged = await h.service.handle(
      eventOf({
        message: `docs(wiki): edit\n\n${grantTrailerLine(`${DRAFT}.${'0'.repeat(64)}`)}\n`,
      }),
    )
    // 3. A receipt that verifies perfectly, for ANOTHER wiki. Without the wiki in the signed material,
    //    one authorized write anywhere would launder every raw edit everywhere (`write-grant.ts`).
    const lifted = await h.service.handle(eventOf({ message: authorizedMessage(OTHER_WIKI) }))
    // 4. A receipt that verifies perfectly, for another PAGE of THIS wiki: one trailer line copied out
    //    of an earlier gate commit of the same wiki. The trailer is public, it sits in the wiki's git
    //    history, and that history is exactly what the actor this backstop exists for can read (plan
    //    decision 2: "a Maintainer editing raw, a permission that silently reverts, and the migration
    //    itself"). Without the page in the signed material this case reported NOTHING, which made the
    //    only sensor in this package for a raw edit silent for every page of every wiki the gate had
    //    ever written to. Plan decision 3 settled the material as a signature over the draft and page.
    const copied = await h.service.handle(
      eventOf({ message: authorizedMessage(WIKI, 'guidelines/vue.md') }),
    )

    for (const report of [raw, forged, lifted, copied]) {
      expect(report).toHaveLength(1)
      expect(report[0].check).toBe('bypass')
      // The finding names the page an operator has to look at, and the commit to look at it in.
      expect(report[0].page).toBe(PAGE)
      expect(report[0].detail).toContain('f00dfeed')
    }
    expect(raw[0].detail).toContain(`carries no ${GRANT_TRAILER} trailer`)
    for (const report of [forged, lifted, copied]) {
      expect(report[0].detail).toContain(`no ${GRANT_TRAILER} trailer verifies`)
      expect(report[0].detail).toContain('this wiki and this page')
    }

    // The control: the same page, with the receipt this server issued for THIS wiki, is not reported.
    // Without it, a check that reported every landed page would pass the three cases above.
    expect(await h.service.handle(eventOf())).toEqual([])
  },
)

ucScenario(
  {
    uc: 'UC-KNOW-22',
    anchor: '6026b7d6',
    scenario: 'A page without its code-path record is reported and not exempt',
  },
  async () => {
    // "Given a page in the store that lacks its code-path record / When the event checks run / Then
    // the checks report the page" (:670-674). The same absence the second scenario has the CHAIN block
    // is reported here by the EVENT checks, over one shared composition (`checks/run-checks.ts`): a
    // backstop that ran a different set of checks than the gate would be a second opinion, and the two
    // would then disagree about what "the mechanical checks passed" means.
    const h = eventHarness()
    // No facts, so the page declares nothing: it owes a record as an L3 guideline page and carries
    // none. Its commit is AUTHORIZED, so the record is the only thing left to report and this claim
    // cannot be satisfied by the bypass finding of the previous one.
    await h.store.upsert(documentOf(PAGE))

    const reported = await h.service.handle(eventOf())

    expect(reported).toEqual([
      {
        check: 'code-path-record',
        page: PAGE,
        detail: expect.stringContaining('absent'),
      },
    ])

    // "And not exempt" needs its counterpart, or the word means nothing: there IS one exemption, and
    // it is a mirrored page. `UC-KNOW-7` is emphatic about this page and it is about this function:
    // the refresh of a mirrored page is "the one write that no gate sees", "the write lands without a
    // gate", "no review runs on it", and "the report holds no failure for that page" (:164-196).
    //
    // The exemption is what keeps the report from filling with failures nobody is allowed to fix: a
    // mirrored page is machine-owned, our side may not edit it, so a record we demanded from it could
    // never be added. "Without the exemption every refresh fills the report with failures that nobody
    // is allowed to fix" (:170-174), and a report everybody has learned to ignore reports nothing.
    //
    // This fixture is a real refresh, so it fails BOTH checks the exemption suppresses: the page
    // carries no code-path record either, and the refresh commit carries no receipt at all because
    // there was no chain to mint one.
    await h.store.upsert(
      documentOf(MIRRORED_PAGE, {
        copyState: 'mirrored',
        origin: 'https://gitlab.example.com/workbench-demo/specification/-/blob/main/security.md',
      }),
    )

    const refreshed = await h.service.handle(
      eventOf({ page: MIRRORED_PAGE, message: 'refresh: pull the standard from its origin' }),
    )

    expect(refreshed).toEqual([])
  },
)

// The draft a chain answers. `draft` answers a `DraftOutcome` because the round budget of
// `UC-KNOW-30` is spent by every draft after the first (`write-shapes.ts`), and a `capped` answer
// carries no `Draft` fields: raising it here, at the call, beats reading a pile of undefined three
// assertions later.
async function draftedIn(service: WriteGateService, chain: string, actor: string): Promise<Draft> {
  const outcome = await service.draft({ chain, actor })
  if (outcome.kind !== 'drafted') {
    throw new Error(`the chain answered "${outcome.kind}" where this case needs a draft`)
  }
  return outcome.draft
}
