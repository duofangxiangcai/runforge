import { Logger } from '@nestjs/common'
import { AuditStore } from '../../audit/audit.store'
import { InMemoryKbStore } from '../in-memory-kb-store'
import type { KbChunk, KbDocument } from '../kb-shape'
import type { KbStore } from '../kb-store'
import { RefreshQueue } from '../refresh-queue'
import type { IngestionReport } from '../kb-ingestor'
import { GENERAL_WIKI, type LayerRule } from './layer'
import { KbStoreWriteCorpus } from './write-corpus'
import { grantTrailerLine, writeReceipt } from './write-grant'
import {
  WIKI_EVENT_ACTION,
  WIKI_EVENT_ACTOR,
  WikiEventService,
  type WikiEventOptions,
} from './wiki-event.service'
import type { KnowledgeCachePort, WikiPageEvent } from './write-shapes'

// The impure half of D7 and the first scenario of `UC-KNOW-22`: "Given a create, an update or a
// delete of a wiki page / When the platform fires the event / Then the harness re-indexes the search
// / And the harness invalidates the injection and guideline caches"
// (know-knowledge-and-context-architecture.md:651-656). Every one of those three clauses is asserted
// here, and so is the fourth thing this service does that the scenario does not mention: it reports,
// because "the report holds no failure for that page" (:194-196) only means something if a report
// exists at all.

const SECRET = 'a-server-side-receipt-secret'
// A wiki as a DEPLOYMENT addresses one: a GitLab project path with its namespace, which is what
// `git-workspace.ts` puts into `<baseUrl>/<wiki>.wiki.git`. It is deliberately NOT equal to
// `GENERAL_WIKI`, whose value is the bare name `general-wiki`, and that mismatch is the trap the
// `generalWiki` option exists for: see the last describe block in this file.
const WIKI = 'workbench-demo/general-wiki'
// A project wiki written the way `GENERAL_WIKI` is, so the cases that do not configure the option
// exercise the DEFAULT general wiki rather than the option.
const PROJECT_WIKI = 'ai-workbench'
const PAGE = 'guidelines/node.md'
const DRAFT = 'a1b2c3d4e5f6'
const RECORD = { codePaths: [{ repo: 'ai-workbench', glob: 'backend/src/**' }] }

// Long enough for the duplicate check to look at it at all: it skips headings and anything under
// twenty characters or four words (`checks/literal-duplicate.ts:45-47`).
const SHARED_LINE = 'The backend follows the node coding standard everywhere.'

function authorizedMessage(wiki = WIKI): string {
  return `docs(wiki): update a page\n\n${grantTrailerLine(writeReceipt(wiki, PAGE, DRAFT, SECRET))}\n`
}

function chunkOf(documentId: string, ordinal: number, content: string): KbChunk {
  return {
    id: `${documentId}#${ordinal}`,
    documentId,
    anchor: 'Node',
    ordinal,
    content,
    tokens: [],
    embedding: [],
  }
}

function documentOf(id: string, lines: string[], facts?: KbDocument['facts']): KbDocument {
  return {
    id,
    source: 'gitlab',
    url: `https://gitlab.example.com/${id}`,
    title: { de: 'Node', en: 'Node', zh: 'Node' },
    sourceLang: 'en',
    contentHash: id,
    sourceLastModified: '2026-09-09T10:00:00.000Z',
    ingestedAt: '2026-09-09T10:00:01.000Z',
    tombstoned: false,
    chunks: lines.map((line, ordinal) => chunkOf(id, ordinal, line)),
    facts,
  }
}

function event(over: Partial<WikiPageEvent> = {}): WikiPageEvent {
  return { wiki: WIKI, page: PAGE, kind: 'update', message: authorizedMessage(), ...over }
}

// The order the steps run in is part of the contract, so every side effect records itself into ONE
// list rather than into three independent spies: a test over three spies can only say each happened,
// never that the re-index came before the read.
//
// The layer table is the corpus reader's argument and no longer this service's option, because the
// reader is what derives a page's layer now. One table for the landed page and for the corpus,
// which is the same reason it is threaded through rather than defaulted (`write-corpus.ts`'s
// `KbStoreWriteCorpus` constructor).
function harness(
  options: WikiEventOptions = { receiptSecret: SECRET },
  layerRules?: readonly LayerRule[],
) {
  const steps: string[] = []
  const invalidated: { injection: string[]; guidelines: string[] } = {
    injection: [],
    guidelines: [],
  }
  const inner = new InMemoryKbStore()
  const audit = new AuditStore()

  const queue = new RefreshQueue(async (): Promise<IngestionReport> => {
    // The job is never expected to run inside these tests; the queue's own spec owns its scheduling.
    // Recording it here would make an assertion depend on microtask timing.
    return {} as IngestionReport
  })
  jest.spyOn(queue, 'trigger').mockImplementation(() => {
    steps.push('re-index')
    return { merged: false, status: queue.status() }
  })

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

  // A recording pass-through rather than a stub: the real store answers, and the wrapper only says
  // when it was asked.
  const store: KbStore = {
    upsert: (doc) => inner.upsert(doc),
    tombstone: (id, at) => inner.tombstone(id, at),
    get: (id) => {
      steps.push('read-page')
      return inner.get(id)
    },
    liveDocuments: () => {
      steps.push('read-corpus')
      return inner.liveDocuments()
    },
    liveDocumentCount: () => inner.liveDocumentCount(),
    hasLiveDocumentWithIdPrefix: (prefix, filter) =>
      inner.hasLiveDocumentWithIdPrefix(prefix, filter),
    indexVersion: () => inner.indexVersion(),
    asOf: () => inner.asOf(),
    searchCandidates: (query, filter, limit) => inner.searchCandidates(query, filter, limit),
  }

  // The REAL corpus reader over the recording store rather than a fake port. That choice is the
  // point of this file: a fake would let this spec pass while the backstop and the draft chain read a
  // stored page two different ways, which is precisely the bug the collapse into one reader fixed.
  // The wrapper still records every store call, so the order assertions read the same as before.
  const corpus = new KbStoreWriteCorpus(store, layerRules)

  const service = new WikiEventService(queue, cache, corpus, audit, options)
  return { service, steps, invalidated, store: inner, audit }
}

async function seed(store: InMemoryKbStore, docs: KbDocument[]): Promise<void> {
  for (const doc of docs) {
    await store.upsert(doc)
  }
}

describe('WikiEventService, the three clauses of UC-KNOW-22 scenario one', () => {
  it('re-indexes the search, invalidates both caches, then reads the page', async () => {
    const { service, steps, invalidated, store } = harness()
    await seed(store, [documentOf(`wiki:${WIKI}/${PAGE}`, ['Prose.'], RECORD)])

    await service.handle(event())

    expect(steps).toEqual([
      're-index',
      'invalidate-injection',
      'invalidate-guidelines',
      'read-page',
      'read-corpus',
      // `pages()`'s `liveDocuments()` pass (`read-corpus`) carries no chunk bodies in production
      // (`PgVectorKbStore.liveDocuments()`), so it re-reads the one matched wiki document through
      // `get()` to load its chunks (`write-corpus.ts`'s `pages()`). The seeded document is exactly
      // this scenario's own page, so one extra `read-page` follows `read-corpus` here.
      'read-page',
    ])
    expect(invalidated.injection).toEqual([`${WIKI}/${PAGE}`])
    expect(invalidated.guidelines).toEqual([`${WIKI}/${PAGE}`])
  })

  it.each(['create', 'update', 'delete'] as const)(
    'does all three for a %s, which is what the scenario names',
    async (kind) => {
      const { service, steps } = harness()
      await service.handle(event({ kind }))
      expect(steps.slice(0, 3)).toEqual([
        're-index',
        'invalidate-injection',
        'invalidate-guidelines',
      ])
    },
  )
})

describe('WikiEventService with no receipt secret configured', () => {
  // THE MOST IMPORTANT CASE IN THIS FILE, and it is a fail-quiet hole rather than a fail-open one:
  // with no secret, `verifyWriteReceipt` refuses everything (`write-grant.ts`), so a service that
  // simply ran the checks would report every page as a bypass, and one that skipped the bypass check
  // would report none. Both are wrong in the same way: a deployment whose secret failed to resolve
  // would look exactly like a wiki with no bypasses in it, or exactly like one where everything is a
  // bypass. So it reports the DEPLOYMENT, once, and says which setting is missing.
  it('reports exactly one finding, naming the configuration and not the page', async () => {
    const { service, store } = harness({})
    await seed(store, [documentOf(`wiki:${WIKI}/${PAGE}`, ['Prose.'])])

    const findings = await service.handle(event({ message: 'Fixed a typo' }))

    expect(findings).toHaveLength(1)
    expect(findings[0].check).toBe('bypass')
    expect(findings[0].detail).toContain('not configured')
  })

  it('still re-indexes and still invalidates both caches', async () => {
    const { service, steps, invalidated } = harness({})
    await service.handle(event())
    expect(steps).toEqual(['re-index', 'invalidate-injection', 'invalidate-guidelines'])
    expect(invalidated.injection).toEqual([`${WIKI}/${PAGE}`])
    expect(invalidated.guidelines).toEqual([`${WIKI}/${PAGE}`])
  })

  it('records the event as denied, so the row is not indistinguishable from a clean sweep', async () => {
    const { service, audit } = harness({})
    await service.handle(event())
    expect(audit.list({ action: WIKI_EVENT_ACTION })).toHaveLength(1)
    expect(audit.list({ action: WIKI_EVENT_ACTION })[0].outcome).toBe('denied')
  })
})

describe('WikiEventService, the backstop over what landed', () => {
  it('reports nothing for an authorized write of a page that carries its record', async () => {
    const { service, store } = harness()
    await seed(store, [documentOf(`wiki:${WIKI}/${PAGE}`, ['Prose.'], RECORD)])
    expect(await service.handle(event())).toEqual([])
  })

  it('reports the missing code-path record of a page that landed without one', async () => {
    const { service, store } = harness()
    await seed(store, [documentOf(`wiki:${WIKI}/${PAGE}`, ['Prose.'])])
    const findings = await service.handle(event())
    expect(findings.map((f) => f.check)).toEqual(['code-path-record'])
    expect(findings[0].page).toBe(PAGE)
  })

  // THE PAIR THE COLLAPSE EXISTS FOR, and it is one case rather than two because neither half alone
  // is the property: what broke was that the SAME stored page declared its record to one reader and
  // declared nothing to the other, so the report depended on which of the two answered. The record
  // lives on `KbDocument.facts` and not in the chunks (the ingest path strips the block out), so a
  // reader that hands the chunks over unchanged shows the checks a page that declares nothing.
  //
  // Both directions are wrong and only one of them is loud: the page WITHOUT a record has to be
  // reported, and the page WITH one has to be clean. A backstop that reports both is a permanently
  // non-empty list nobody reads any more, which is the failure the corpus names for this very record
  // ("Without the record the drift job returns almost nothing, and the empty list reads as no
  // drift", know-knowledge-and-context-architecture.md:646-649) and the one plan decision 6 refuses.
  it('answers the stored code-path record either way through the one reader', async () => {
    const declared = harness()
    await seed(declared.store, [documentOf(`wiki:${WIKI}/${PAGE}`, ['Prose.'], RECORD)])
    expect(await declared.service.handle(event())).toEqual([])

    const silent = harness()
    await seed(silent.store, [documentOf(`wiki:${WIKI}/${PAGE}`, ['Prose.'])])
    expect((await silent.service.handle(event())).map((f) => f.check)).toEqual(['code-path-record'])
  })

  it('reports a raw edit through the bypass check', async () => {
    const { service, store } = harness()
    await seed(store, [documentOf(`wiki:${WIKI}/${PAGE}`, ['Prose.'], RECORD)])
    const findings = await service.handle(event({ message: 'Edited in the wiki UI' }))
    expect(findings.map((f) => f.check)).toEqual(['bypass'])
  })

  // The mirrored exemption end to end, because it has to survive the assembly and not only the pure
  // check: a refresh carries no receipt, and reporting it would fill the report with failures nobody
  // is allowed to fix (:170-174).
  it('reports nothing for the refresh of a mirrored page', async () => {
    const { service, store, audit } = harness()
    await seed(store, [
      documentOf(`wiki:${WIKI}/${PAGE}`, ['Prose.'], {
        copyState: 'mirrored',
        origin: 'https://gitlab.example.com/workbench-demo/specification/-/blob/main/node.md',
      }),
    ])

    expect(await service.handle(event({ message: 'Refreshed from the origin' }))).toEqual([])
    expect(audit.list({ action: WIKI_EVENT_ACTION })[0].outcome).toBe('ok')
  })

  // A page the store does not hold yet. The re-index is a queue trigger and does not finish before
  // this read (`refresh-queue.ts:38-44`), so a create can genuinely arrive before its document does.
  // Only the bypass check can run then, and it still runs: a raw create must not go unreported just
  // because the store has not caught up.
  it('still reports a bypass for a page the store does not hold yet', async () => {
    const { service } = harness()
    const findings = await service.handle(event({ kind: 'create', message: 'Made a page' }))
    expect(findings.map((f) => f.check)).toEqual(['bypass'])
  })

  it('reports nothing but does not crash on a delete, which has no page to read', async () => {
    const { service } = harness()
    expect(await service.handle(event({ kind: 'delete' }))).toEqual([])
  })

  // Proves the corpus is built from the live documents of this wiki. The pages have to sit in
  // DIFFERENT layers for the duplicate check to look at them at all, since "one token in two
  // layers is one finding" and a repetition inside one layer is a wording matter
  // (`checks/literal-duplicate.ts:119-122`).
  it('finds a literal duplicate against another layer of the same wiki', async () => {
    const { service, store } = harness()
    await seed(store, [
      documentOf(`wiki:${WIKI}/${PAGE}`, [SHARED_LINE], RECORD),
      documentOf(`wiki:${WIKI}/memory.md`, [SHARED_LINE], RECORD),
    ])
    const findings = await service.handle(event())
    expect(findings.map((f) => f.check)).toEqual(['literal-duplicate'])
  })

  it('does not find a duplicate in an unrelated project wiki', async () => {
    // The corpus reaches into the GENERAL wiki and nowhere else (`write-corpus.ts:comparableWikis`).
    // Another project's wiki is not compared against, and that is the layer architecture's own
    // reading rather than a limit of the reader: the same rule in two project wikis "is the signal
    // that it was never project specific", so it "moves up into `general-wiki`, and the projects
    // drop their copies" (`docs/knowledge-layers.md`). Reporting it here would tell each project
    // about a page in a wiki its own draft cannot touch, since a chain is bound to one wiki
    // (plan 5.1 point 4).
    const { service, store } = harness()
    await seed(store, [
      documentOf(`wiki:${WIKI}/${PAGE}`, [SHARED_LINE], RECORD),
      documentOf('wiki:workbench-demo/other-wiki/memory.md', [SHARED_LINE], RECORD),
    ])
    expect(await service.handle(event())).toEqual([])
  })

  it('does not report a page as a duplicate of itself', async () => {
    const { service, store } = harness()
    await seed(store, [documentOf(`wiki:${WIKI}/${PAGE}`, [SHARED_LINE], RECORD)])
    expect(await service.handle(event())).toEqual([])
  })
})

describe('WikiEventService, the audit row', () => {
  it('appends exactly one row per event, whatever the findings', async () => {
    const { service, store, audit } = harness()
    await seed(store, [documentOf(`wiki:${WIKI}/${PAGE}`, ['Prose.'])])
    await service.handle(event())
    await service.handle(event({ message: 'Edited in the wiki UI' }))
    expect(audit.list({ action: WIKI_EVENT_ACTION })).toHaveLength(2)
  })

  it('records ok when there is no finding and denied when there is one', async () => {
    const { service, store, audit } = harness()
    await seed(store, [documentOf(`wiki:${WIKI}/${PAGE}`, ['Prose.'], RECORD)])
    await service.handle(event())
    await service.handle(event({ message: 'Edited in the wiki UI' }))
    expect(audit.list({ action: WIKI_EVENT_ACTION }).map((row) => row.outcome)).toEqual([
      'ok',
      'denied',
    ])
  })

  it('names the wiki and the page as the target, and the machine as the actor', async () => {
    const { service, audit } = harness()
    await service.handle(event())
    const [row] = audit.list({ action: WIKI_EVENT_ACTION })
    expect(row.target).toBe(`${WIKI}/${PAGE}`)
    expect(row.actor).toBe(WIKI_EVENT_ACTOR)
  })

  it('carries the check names of the findings', async () => {
    const { service, store, audit } = harness()
    await seed(store, [documentOf(`wiki:${WIKI}/${PAGE}`, ['Prose.'])])
    await service.handle(event({ message: 'Edited in the wiki UI' }))
    const [row] = audit.list({ action: WIKI_EVENT_ACTION })
    expect(row.detail).toEqual({
      findings: 2,
      blocking: 2,
      remarks: 0,
      checks: ['bypass', 'code-path-record'],
    })
  })

  // The audit row and the per-finding log lines are the ONLY reporting this service has — the
  // controller has already answered the platform and its own .catch writes a single generic warn. A
  // rejection out of the check phase therefore used to delete the record of the event entirely,
  // which is the failure this file's header calls out: a report nobody reads.
  it('still records the event when the check phase fails, as error rather than ok or denied', async () => {
    const { service, store, audit } = harness()
    jest.spyOn(store, 'get').mockRejectedValue(new Error('store unavailable'))
    await expect(service.handle(event())).rejects.toThrow('store unavailable')
    const rows = audit.list({ action: WIKI_EVENT_ACTION })
    expect(rows).toHaveLength(1)
    expect(rows[0].outcome).toBe('error')
    expect(rows[0].target).toBe(`${WIKI}/${PAGE}`)
  })

  it('names the failed check phase in the row without quoting the page', async () => {
    const { service, store, audit } = harness()
    jest.spyOn(store, 'get').mockRejectedValue(new Error('store unavailable'))
    await expect(service.handle(event())).rejects.toThrow()
    const [row] = audit.list({ action: WIKI_EVENT_ACTION })
    expect(row.detail).toMatchObject({ findings: 0, blocking: 0, remarks: 0 })
    expect(JSON.stringify(row.detail)).toContain('store unavailable')
  })

  // THE HOLE THIS CLOSES: a finding's detail quotes the page's own declaration back at the reader
  // (`checks/copy-state.ts:80-84` interpolates the origin), and an audit row is a durable record read
  // over an HTTP surface. Only the discriminating facts belong in it, which is the rule
  // `admission.ts:79-81` states for the same reason.
  it('carries no page content, not even through a finding detail', async () => {
    const origin = 'https://confluence.internal/display/SECRET/space'
    const { service, store, audit } = harness()
    await seed(store, [documentOf(`wiki:${WIKI}/${PAGE}`, ['Prose.'], { origin, ...RECORD })])

    const findings = await service.handle(event())
    expect(findings.some((f) => f.detail.includes(origin))).toBe(true)

    const [row] = audit.list({ action: WIKI_EVENT_ACTION })
    expect(JSON.stringify(row.detail)).not.toContain('confluence.internal')
    expect(JSON.stringify(row.detail)).not.toContain('Prose.')
  })
})

describe('WikiEventService, the report reaches a log', () => {
  // "Without the record the drift job returns almost nothing, and the empty list reads as no drift"
  // (:646-648) is the corpus warning about a report nobody reads. A finding that exists only as a
  // return value from a detached call reaches nobody at all, which is why this is asserted rather
  // than left to the caller.
  it('logs one warning per finding', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    try {
      const { service, store } = harness()
      await seed(store, [documentOf(`wiki:${WIKI}/${PAGE}`, ['Prose.'])])
      const findings = await service.handle(event({ message: 'Edited in the wiki UI' }))
      expect(findings).toHaveLength(2)
      expect(warn).toHaveBeenCalledTimes(2)
      expect(warn.mock.calls.map((call) => String(call[0]))).toEqual([
        expect.stringContaining('bypass'),
        expect.stringContaining('code-path-record'),
      ])
    } finally {
      warn.mockRestore()
    }
  })

  it('logs nothing when there is no finding', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    try {
      const { service, store } = harness()
      await seed(store, [documentOf(`wiki:${WIKI}/${PAGE}`, ['Prose.'], RECORD)])
      await service.handle(event())
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })
})

describe('WikiEventService, the configured layer rules', () => {
  // The layer decides whether a page owes a code-path record at all, so the table the landed page is
  // classified with has to be the configured one. A reader that fell back to the default table would
  // answer L5 for a wiki whose guideline root is configured elsewhere, and L5 owes a record too, so
  // the failure would be silent in one direction and loud in the other.
  //
  // The table reaches this service through the corpus reader and not through its own options, which
  // is what stops the two from drifting: the landed page and the corpus pages it is compared against
  // are classified by one table because they come out of one reader.
  it('classifies the landed page with the configured table', async () => {
    const { service, store } = harness({ receiptSecret: SECRET }, [
      { wiki: WIKI, pathPrefix: 'guidelines/', layer: 'L1' },
    ])
    await seed(store, [documentOf(`wiki:${WIKI}/${PAGE}`, ['Prose.'])])
    // L1 owes no code-path record (`layer.ts`'s `owesCodePathRecord`), so the same page that is
    // reported under the default table is clean under this one.
    expect(await service.handle(event())).toEqual([])
  })
})

describe('WikiEventService, the general wiki the backstop also reads', () => {
  // THE HOLE THIS BLOCK CLOSES, and it is the same one the draft chain had: the corpus was read for
  // the ONE wiki the event names, while `docs/knowledge-layers.md` deliberately puts the two halves
  // of the duplicate it worries about most in DIFFERENT wikis. The general rules and the global
  // memory page are in the general wiki, a project's own L2, L3 and L5 pages are in that project's
  // wiki, and "a project page that merely restates a general rule is a defect, not emphasis" there.
  //
  // It is asserted through the event path as well as through the gate because the two runs have to
  // be THE SAME SET OF CHECKS over the same corpus. The corpus calls the event run "the backstop and
  // not the gate" (know-knowledge-and-context-architecture.md:644-645) rather than a second opinion,
  // and a backstop that read a smaller corpus than the gate would clear pages the gate would have
  // refused.
  it('finds a literal duplicate of a landed project page on a page of the GENERAL wiki', async () => {
    const { service, store } = harness()
    await seed(store, [
      documentOf(`wiki:${PROJECT_WIKI}/${PAGE}`, [SHARED_LINE], RECORD),
      // The general wiki's memory page, which is L1 while the landed page is L3, so the two are in
      // different layers and the check looks at them at all.
      documentOf(`wiki:${GENERAL_WIKI}/memory.md`, [SHARED_LINE], RECORD),
    ])

    const findings = await service.handle(
      event({ wiki: PROJECT_WIKI, message: authorizedMessage(PROJECT_WIKI) }),
    )

    expect(findings.map((f) => f.check)).toEqual(['literal-duplicate'])
    // The wiki is in the detail, and it has to be: `memory.md` is a page of every wiki, so the path
    // alone would not tell the agent which copy it is being asked about.
    expect(findings[0].detail).toContain(`of wiki "${GENERAL_WIKI}"`)
  })

  it('reads one wiki for an event in the general wiki itself, so no page is listed twice', async () => {
    // `comparableWikis` collapses the pair when the two are equal. Without the collapse the general
    // wiki's own pages would be in the corpus twice, and the duplicate check emits one finding per
    // other page on purpose (`checks/literal-duplicate.ts`), so the agent would be handed the same
    // canonical-copy question twice.
    const { service, store } = harness({ receiptSecret: SECRET, generalWiki: WIKI })
    await seed(store, [
      documentOf(`wiki:${WIKI}/${PAGE}`, [SHARED_LINE], RECORD),
      documentOf(`wiki:${WIKI}/memory.md`, [SHARED_LINE], RECORD),
    ])

    expect((await service.handle(event())).map((f) => f.check)).toEqual(['literal-duplicate'])
  })

  // THE TRAP, and it is worth a case of its own because a fix that trusted the constant would look
  // exactly like a working feature. `GENERAL_WIKI` is the bare name `general-wiki` (`layer.ts`),
  // while the `wiki` this write path passes around is the GitLab path with its namespace, which is
  // what `git-workspace.ts` builds `<baseUrl>/<wiki>.wiki.git` from. So on a deployment that
  // addresses its general wiki as `workbench-demo/general-wiki`, the default names a wiki no stored id ever
  // matches: the cross-wiki read then finds nothing, and an empty read is indistinguishable from a
  // clean wiki. The remedy is a setting, `KB_WRITE_GENERAL_WIKI`, and both halves are asserted.
  it('finds nothing across wikis while the default name is not how the deployment addresses it', async () => {
    const { service, store } = harness()
    await seed(store, [
      documentOf(`wiki:workbench-demo/${PROJECT_WIKI}/${PAGE}`, [SHARED_LINE], RECORD),
      documentOf(`wiki:${WIKI}/memory.md`, [SHARED_LINE], RECORD),
    ])

    const findings = await service.handle(
      event({
        wiki: `workbench-demo/${PROJECT_WIKI}`,
        message: authorizedMessage(`workbench-demo/${PROJECT_WIKI}`),
      }),
    )

    // Silently empty, which is the honest record of what an unconfigured deployment gets rather than
    // something this package can paper over: the general wiki is addressed as `workbench-demo/general-wiki`
    // here and the default looks for `general-wiki`.
    expect(findings).toEqual([])
  })

  it('finds the duplicate once the deployment names its general wiki', async () => {
    const { service, store } = harness({ receiptSecret: SECRET, generalWiki: WIKI })
    await seed(store, [
      documentOf(`wiki:workbench-demo/${PROJECT_WIKI}/${PAGE}`, [SHARED_LINE], RECORD),
      documentOf(`wiki:${WIKI}/memory.md`, [SHARED_LINE], RECORD),
    ])

    const findings = await service.handle(
      event({
        wiki: `workbench-demo/${PROJECT_WIKI}`,
        message: authorizedMessage(`workbench-demo/${PROJECT_WIKI}`),
      }),
    )

    expect(findings.map((f) => f.check)).toEqual(['literal-duplicate'])
    expect(findings[0].detail).toContain(`of wiki "${WIKI}"`)
  })
})

describe('WikiEventService, the repository estate the backstop judges a record against', () => {
  // THE HOLE THIS BLOCK CLOSES, and it is the general wiki's hole one field over. The repository
  // half of the code-path check fires only for a caller that knows the configured roots
  // (`checks/code-path-record.ts`), the draft chain was given them and this service was not, so the
  // gate refused a recorded repository nobody configured while the backstop reported the same page
  // as clean. Two runs of one check answering differently is what `runMechanicalChecks` exists to
  // prevent, and it is the one thing "the backstop and not the gate"
  // (know-knowledge-and-context-architecture.md:644-645) forbids.
  it('reports a recorded repository no configured root answers to', async () => {
    const { service, store } = harness({
      receiptSecret: SECRET,
      codeRoots: ['/srv/repos/sampleapp-core'],
    })
    await seed(store, [documentOf(`wiki:${WIKI}/${PAGE}`, ['Prose.'], RECORD)])

    const findings = await service.handle(event())

    expect(findings.map((f) => f.check)).toEqual(['code-path-record'])
    // The recorded name and the ones that do resolve, because the fix is almost always one of the
    // latter spelled the way this deployment holds it.
    expect(findings[0].detail).toContain('"ai-workbench"')
    expect(findings[0].detail).toContain('"sampleapp-core"')
  })

  it('reports nothing when a configured root answers to the recorded repository', async () => {
    // The other direction, so the case above cannot pass for a backstop that reports every record
    // it is shown.
    const { service, store } = harness({
      receiptSecret: SECRET,
      codeRoots: ['/srv/repos/ai-workbench'],
    })
    await seed(store, [documentOf(`wiki:${WIKI}/${PAGE}`, ['Prose.'], RECORD)])

    expect(await service.handle(event())).toEqual([])
  })

  it('reports nothing on a deployment that configures no root at all', async () => {
    // THE DEPLOYMENT THAT HAS TO KEEP WORKING. An empty estate knows no repository rather than
    // knowing that every recorded one is wrong, so the check resolves nothing and the report reads
    // exactly as it did before the repository half existed. Every other case in this file relies on
    // that, since none of them passes a root.
    const { service, store } = harness({ receiptSecret: SECRET, codeRoots: [] })
    await seed(store, [documentOf(`wiki:${WIKI}/${PAGE}`, ['Prose.'], RECORD)])

    expect(await service.handle(event())).toEqual([])
  })

  // THE HOLE THIS CASE CLOSES, and it is the one plan decision 6 names. The remark is TRUE and it
  // REPEATS: a page that truthfully documents a system this deployment holds no checkout of produces
  // it on every event that touches the page, for as long as the page exists. Every one of those
  // events wrote `denied` into the audit trail, for a finding that would have blocked nothing, and a
  // warning into the log. A report that always says the same thing is one nobody reads, and the
  // pages it buries are the ones that needed reading.
  it('audits ok and does not warn when the only finding is a repository remark', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
    try {
      const { service, store, audit } = harness({
        receiptSecret: SECRET,
        codeRoots: ['/srv/repos/sampleapp-core'],
      })
      await seed(store, [documentOf(`wiki:${WIKI}/${PAGE}`, ['Prose.'], RECORD)])

      const findings = await service.handle(event())

      // The remark is still reported. This case is about what it COSTS, not about silencing it.
      expect(findings.map((f) => f.remark)).toEqual([true])
      const [row] = audit.list({ action: WIKI_EVENT_ACTION })
      expect(row.outcome).toBe('ok')
      expect(row.detail).toEqual({
        findings: 1,
        blocking: 0,
        remarks: 1,
        checks: ['code-path-record'],
      })
      // It reaches the log at the ordinary level and not as a warning: a true sentence that asks
      // nobody to do anything is how a warning log stops being read.
      expect(warn).not.toHaveBeenCalled()
      expect(log).toHaveBeenCalledWith(expect.stringContaining('"ai-workbench"'))
    } finally {
      warn.mockRestore()
      log.mockRestore()
    }
  })

  // A remark next to a blocking finding must not soften the row: the outcome is read off the
  // blocking ones alone, so one of them is enough for `denied`.
  it('still audits denied when a blocking finding accompanies the remark', async () => {
    const { service, store, audit } = harness({
      receiptSecret: SECRET,
      codeRoots: ['/srv/repos/sampleapp-core'],
    })
    await seed(store, [documentOf(`wiki:${WIKI}/${PAGE}`, ['Prose.'], RECORD)])

    await service.handle(event({ message: 'Edited in the wiki UI' }))

    const [row] = audit.list({ action: WIKI_EVENT_ACTION })
    expect(row.outcome).toBe('denied')
    expect(row.detail).toEqual({
      findings: 2,
      blocking: 1,
      remarks: 1,
      checks: ['bypass', 'code-path-record'],
    })
  })

  // The way out, end to end through the options an operator configures: a name they have looked at
  // and accepted stops producing the remark at all, rather than producing a quieter one.
  it('excuses a repository the deployment has accepted as genuinely foreign', async () => {
    const { service, store } = harness({
      receiptSecret: SECRET,
      codeRoots: ['/srv/repos/sampleapp-core'],
      excusedRepositories: ['ai-workbench'],
    })
    await seed(store, [documentOf(`wiki:${WIKI}/${PAGE}`, ['Prose.'], RECORD)])

    expect(await service.handle(event())).toEqual([])
  })
})
