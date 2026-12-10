import { Logger } from '@nestjs/common'
import { ucScenario } from '../../testing/uc-scenario'
import { AuditStore } from '../../audit/audit.store'
import { InMemoryKbStore } from '../in-memory-kb-store'
import type { IngestionReport } from '../kb-ingestor'
import type { KbChunk, KbDocument } from '../kb-shape'
import { RefreshQueue } from '../refresh-queue'
import { WikiEventService } from './wiki-event.service'
import { KbStoreWriteCorpus, wikiDocumentId } from './write-corpus'
import type { KnowledgeCachePort, WikiPageEvent } from './write-shapes'

// UC-KNOW-7, claimed over the REAL impure half of the event backstop (`WikiEventService`), the REAL
// `KbStoreWriteCorpus` and the REAL `checkLandedPage` behind it, the same composition
// `uc-know-22.spec.ts` claims `UC-KNOW-22` over. What is doubled is the store fixture: no source
// reader ingests a wiki yet (`write-corpus.ts` and `uc-know-22.spec.ts` both record the same
// limit), so "the machine refreshes a mirrored page" is modelled as a direct write into
// `InMemoryKbStore` — the shape a real ingest would leave — rather than as a git push this package
// has no mirror-refresh job to drive. That single substitution is what "no gate" means at this
// seam: this file constructs no `WriteGateService`, mints no grant, and holds no `DocReviewPort`
// anywhere, so the write below reaches the store by the only path this file has, which is also the
// only path a machine refresh has in the architecture the corpus describes.
//
// **UC-KNOW-7's second scenario, "The documentation agent cannot edit a mirrored page", is claimed
// in `docs/agent/doc-agent.service.spec.ts`, not here.** The refusal lives in the documentation
// agent's placement path (`doc-agent.helpers.ts`'s `mirroredRefusal`), which reads the page's
// `copyState` from the corpus and answers `not-editable` with the origin as the place to correct,
// and that spec owns the harness that drives the path.

const WIKI = 'general-wiki'
const SECRET = 'a-server-side-receipt-secret'
const MIRRORED_PAGE = 'guidelines/mirrored-security.md'
const ORIGIN = 'https://gitlab.example.com/workbench-demo/specification/-/blob/main/security.md'

// A banned marketing adjective (`checks/word-lists.ts`'s `BANNED_WORDS`), so the third scenario's
// fixture fails a GUIDELINE check (`WP-40.6`) and not only the two D3 integrity checks
// `uc-know-22.spec.ts` already exercises for a mirrored page. Without this the claim that "the
// guideline checks skip a mirrored page" would rest entirely on checks the mirrored exemption was
// argued for from a different use-case.
const BANNED_WORD_SENTENCE = 'This page describes a seamless way to rotate the credential.'

function chunkOf(documentId: string, ordinal: number, anchor: string, content: string): KbChunk {
  return {
    id: `${documentId}#${ordinal}`,
    documentId,
    anchor,
    ordinal,
    content,
    tokens: [],
    embedding: [],
  }
}

// A landed page carrying the banned word, with or without a copy-state declaration. No
// `code-paths` record on either side, on purpose: an L3 page owes one unless it is mirrored
// (`checks/code-path-record.ts`'s `owesRecord`), so the absence is itself part of what the
// mirrored case has to suppress and the control has to report.
function documentOf(facts?: KbDocument['facts']): KbDocument {
  const id = wikiDocumentId(WIKI, MIRRORED_PAGE)
  return {
    id,
    source: 'gitlab',
    url: `https://gitlab.example.com/${id}`,
    title: { de: MIRRORED_PAGE, en: MIRRORED_PAGE, zh: MIRRORED_PAGE },
    sourceLang: 'en',
    contentHash: id,
    sourceLastModified: '2026-09-18T10:00:00.000Z',
    ingestedAt: '2026-09-18T10:00:01.000Z',
    tombstoned: false,
    chunks: [
      chunkOf(id, 0, 'Mirrored security', `# ${MIRRORED_PAGE}`),
      chunkOf(id, 1, 'Mirrored security', BANNED_WORD_SENTENCE),
    ],
    facts,
  }
}

// A refresh commit, exactly as the corpus describes one: "A refresh carries no grant, because there
// is no chain to mint one" (`event-checks.ts`'s own comment on the same exemption). No
// `Kb-Write-Grant` trailer anywhere in the message.
function refreshEvent(over: Partial<WikiPageEvent> = {}): WikiPageEvent {
  return {
    wiki: WIKI,
    page: MIRRORED_PAGE,
    kind: 'update',
    commit: 'f00dfeed',
    message: 'refresh: pull the standard from its origin',
    ...over,
  }
}

// The same event harness `uc-know-22.spec.ts` builds: the REAL `WikiEventService`, over the REAL
// `KbStoreWriteCorpus` and a REAL `InMemoryKbStore`, with a recording `RefreshQueue.trigger` and a
// recording `KnowledgeCachePort` because neither cache exists yet (`WP-39.7`) and the honest claim
// is that the receiver calls the invalidation port, not that a cache holds anything.
interface Harness {
  service: WikiEventService
  store: InMemoryKbStore
}

function harness(): Harness {
  const store = new InMemoryKbStore()
  const queue = new RefreshQueue(async (): Promise<IngestionReport> => ({}) as IngestionReport)
  jest.spyOn(queue, 'trigger').mockImplementation(() => ({ merged: false, status: queue.status() }))

  const cache: KnowledgeCachePort = {
    async invalidateInjection(): Promise<void> {},
    async invalidateGuidelines(): Promise<void> {},
  }

  // The findings are a report and this suite reads them off the return value, so the log line is
  // silenced the same way `uc-know-22.spec.ts` silences it, to keep the claim's own output
  // readable.
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)

  const service = new WikiEventService(
    queue,
    cache,
    new KbStoreWriteCorpus(store),
    new AuditStore(),
    { receiptSecret: SECRET },
  )
  return { service, store }
}

ucScenario(
  { uc: 'UC-KNOW-7', anchor: 'f4358fdc', scenario: 'The machine refresh passes no gate' },
  async () => {
    // "Given a mirrored page" (:180). "When the machine refreshes it from the origin" (:181): the
    // refresh is modelled as the direct store write described at the top of this file — the shape a
    // real ingest of the refreshed content would leave, reached without ever constructing a
    // `WriteGateService`, minting a grant, or opening a chain. Nothing in this test can call a gate,
    // because nothing in this test holds one.
    const { service, store } = harness()
    await store.upsert(documentOf({ copyState: 'mirrored', origin: ORIGIN }))

    // "Then the write lands without a gate" (:182). The write already landed above by construction;
    // what this checks is that the one mechanism that COULD retroactively flag an ungated write —
    // the bypass check, over a commit that truthfully carries no `Kb-Write-Grant` trailer — does
    // not, because the page is mirrored. A raw edit of an ordinary page produces exactly this
    // finding (`checkLandedPage`'s bypass check, asserted for the general case in
    // `uc-know-22.spec.ts`); this page produces none.
    const report = await service.handle(refreshEvent())
    expect(report).toEqual([])

    // "And no review runs on it" (:183). This is a structural claim, stated as one rather than
    // dressed up as a spy on a port that could have been called: `WikiEventService`'s constructor
    // (above) takes a `RefreshQueue`, a `KnowledgeCachePort`, a `WriteCorpusPort` and an
    // `AuditStore` — no `DocReviewPort`, and this file imports no `DocReviewPort` anywhere. The only
    // reviewer in this write path is asked from inside `WriteGateService.draft`
    // (`write-gate.service.ts`), which nothing here constructs or calls, so there is no reviewer
    // anywhere in this test that a write could have reached.

    // The write is genuinely visible to the read side, which is "landed" and not merely "not
    // refused": the corpus reader the gate itself would consult answers with the refreshed page.
    const corpus = new KbStoreWriteCorpus(store)
    expect(await corpus.page(WIKI, MIRRORED_PAGE)).toBeDefined()
  },
)

ucScenario(
  { uc: 'UC-KNOW-7', anchor: '38b3b034', scenario: 'The guideline checks skip a mirrored page' },
  async () => {
    // "Given a refreshed mirrored page" (:188), one that would fail on three different grounds if
    // it were not mirrored: no `Kb-Write-Grant` trailer (bypass), no code-path record
    // (`code-path-record`), and a banned marketing adjective in its prose (`banned-words`, one of
    // `WP-40.6`'s five guideline checks, and the reason this fixture carries its own prose rather
    // than reusing `uc-know-22.spec.ts`'s).
    const mirrored = harness()
    await mirrored.store.upsert(documentOf({ copyState: 'mirrored', origin: ORIGIN }))

    // "When the wiki event checks run" (:189).
    const report = await mirrored.service.handle(refreshEvent())

    // "Then the checks skip the guideline checks for that page" (:190) "And the report holds no
    // failure for that page" (:191). Not one of the three failures this fixture would otherwise draw
    // reaches the report.
    expect(report).toEqual([])

    // THE CONTROL, so the exemption is shown to suppress findings that genuinely exist and not to
    // agree with an input that produces none — the same discipline `event-checks.spec.ts` and
    // `uc-know-22.spec.ts` both apply to this exemption. Same page, same absent trailer, same
    // banned word, one declared state changed from `mirrored` to `migrated`: a state that "belongs
    // to the wiki" (:145-146) and owes every one of these checks.
    const control = harness()
    await control.store.upsert(documentOf({ copyState: 'migrated', origin: ORIGIN }))
    const controlReport = await control.service.handle(refreshEvent())
    expect(controlReport.map((finding) => finding.check)).toEqual([
      'bypass',
      'code-path-record',
      'banned-words',
    ])
  },
)
