import { ucScenario } from '../../testing/uc-scenario'
import { AuditStore } from '../../audit/audit.store'
import { runMechanicalChecks } from './checks/run-checks'
import { draftId } from './draft'
import { InMemoryDraftStore } from './draft-store'
import { decideWrite } from './write-gate'
import { WriteGateService, type WriteGateOptions } from './write-gate.service'
import type { WriteCorpusPort } from './write-corpus'
import type {
  CorpusPage,
  DocReviewPort,
  DocReviewRequest,
  Draft,
  ReviewVerdict,
  WikiWriteOutcome,
  WikiWriteRequest,
  WikiWriterPort,
  WorkspaceMaterial,
  WriteWorkspace,
  WriteWorkspacePort,
} from './write-shapes'

// `UC-KNOW-31`'s claim (WP-39.6, D11): "The first import of a page passes the same gate as any
// other write" (know-knowledge-and-context-architecture.md:875).
//
// The claim is driven through the REAL `WriteGateService`, because "the same gate as any other
// write" is not a property of a check, it is a property of the path: plan 5.1 makes an import a diff
// like any other precisely so that the first import and every later write take literally the same
// route rather than an equivalent one. Asserting it over `classifyDraft` or `runMechanicalChecks`
// alone would assert the pieces and skip the sentence.
//
// So the fakes here are the workspace, the reviewer, the writer and the corpus, and the draft store,
// the audit store and everything between them are the production objects. What the fakes supply is
// the INPUT of the case: a workspace whose material is the first import of a page, which is an added
// file plus its content. `write-gate.service.spec.ts` establishes this shape and the fakes are
// written out again here rather than shared, for the reason that file gives: what each one answers
// is the input of the case, and a shared fake hides which answer a case depends on.
//
// The second scenario used to stay pending; the seam test it rests on is below, and `WP-40.6` now
// claims it once the guideline checks exist to produce the refusal for real (see the scenario
// itself, further down).

const WIKI = 'general-wiki'
const BASE = '4f2b8c1d9e7a6350b1c2d3e4f5a6b7c8d9e0f1a2'

// The imported page. It lands in the guideline tree, so `layer.ts` answers L3 by path, and L3 is a
// RULE LAYER: every change to L1, L2 or L3 is forced to a human confirmation, "because these are
// rules and not facts" (`know-knowledge-and-context-architecture.md:313-314`). That is the
// strongest form of "the draft chain gates the import"
// (`know-knowledge-and-context-architecture.md:889`) available to assert, and it is also the
// realistic case, since what gets imported from a standards store is a guideline rather than a
// note.
const IMPORT_PAGE = 'guidelines/standards/coding-style.md'
const ORIGIN = 'https://wiki.example.com/display/ENG/coding-style'

// One line of prose. Kept deliberately unlike any rule: the corpus fake below is empty, so the
// duplicate check has nothing to compare against anyway, and a line that reads like a rule would
// invite a later reader to think this case depends on that.
const IMPORT_BODY = ['# Coding style', '', 'The imported text of the engineering standard.', '']

// `copy-state: mirrored` and nothing else would already be a finding, which is what makes the two
// halves of this fixture the assertion: "The import records the origin of the page" (:882), so the
// page that names its origin passes and the page that does not is reported. Mirrored rather than
// migrated because a mirrored page is exempt from the code-path record (`checks/code-path-record.ts`,
// the one assumption plan decision 5 flags for review), so this fixture answers about the copy state
// and about nothing else.
function importContent(withOrigin: boolean): string {
  const front = ['copy-state: mirrored', ...(withOrigin ? [`origin: '${ORIGIN}'`] : [])]
  return ['---', ...front, '---', '', ...IMPORT_BODY].join('\n')
}

// The patch of a first import: a new file, every line added. Built FROM the content rather than
// written out beside it, because `parseUnifiedDiff` refuses a hunk whose declared counts do not
// match its body, and two hand-maintained copies of one page would drift the first time the content
// changes.
function importPatch(content: string): string {
  const lines = content.split('\n')
  // A trailing newline terminates the last line rather than starting another one, the same reading
  // `parseUnifiedDiff` takes of its own input.
  const body = lines[lines.length - 1] === '' ? lines.slice(0, -1) : lines
  return [
    `diff --git a/${IMPORT_PAGE} b/${IMPORT_PAGE}`,
    'new file mode 100644',
    'index 0000000..1a2b3c4',
    '--- /dev/null',
    `+++ b/${IMPORT_PAGE}`,
    `@@ -0,0 +1,${body.length} @@`,
    ...body.map((line) => `+${line}`),
    '',
  ].join('\n')
}

function importMaterial(withOrigin = true): WorkspaceMaterial {
  const content = importContent(withOrigin)
  return {
    wiki: WIKI,
    base: BASE,
    patch: importPatch(content),
    pages: [{ path: IMPORT_PAGE, content }],
  }
}

// The importing caller, which over the workbench interface is the party that opens the chain and is
// NOT the deciding person (`UC-KNOW-29`, :833-835).
const IMPORTER = 'documentation-agent'
// The deciding person, a second party, who confirms by making the authorize call themselves.
const PERSON = 'malte'
const SECRET = 'the-wiki-write-secret'
const NOW = 1_770_000_000_000
const CHAIN_OPENED_AT = '2026-09-09T08:00:00.000Z'

class FakeWorkspace implements WriteWorkspace {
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

  async dispose(): Promise<void> {}
}

class FakeWorkspacePort implements WriteWorkspacePort {
  material: WorkspaceMaterial = importMaterial()

  async open(wiki: string, chain: string): Promise<WriteWorkspace> {
    return new FakeWorkspace(chain, wiki, BASE, `/srv/kb-write/${chain}`, () => this.material)
  }
}

class FakeDocReview implements DocReviewPort {
  verdict: ReviewVerdict = { kind: 'approved' }
  readonly reviewed: string[] = []

  async review({ draft }: DocReviewRequest): Promise<ReviewVerdict> {
    this.reviewed.push(draft.id)
    return this.verdict
  }
}

class FakeWikiWriter implements WikiWriterPort {
  readonly requests: WikiWriteRequest[] = []
  outcome: WikiWriteOutcome = { kind: 'written', commit: 'a1b2c3d', grantId: 'receipt-1' }

  async write(request: WikiWriteRequest): Promise<WikiWriteOutcome> {
    this.requests.push(request)
    return this.outcome
  }
}

// Empty on purpose, and it is the honest state: no source reader ingests a wiki yet, so `pages()`
// answers an empty list in a real deployment today (`write-corpus.ts`). The duplicate check
// therefore finds nothing here, which is why this file asserts the copy-state half of the checks and
// `uc-know-28.spec.ts` asserts the duplicate half over its own fixtures.
class FakeWriteCorpus implements WriteCorpusPort {
  stored: CorpusPage[] = []

  async pages(): Promise<CorpusPage[]> {
    return this.stored
  }

  async page(wiki: string, path: string): Promise<CorpusPage | undefined> {
    return this.stored.find((page) => page.wiki === wiki && page.path === path)
  }
}

interface Harness {
  service: WriteGateService
  workspaces: FakeWorkspacePort
  review: FakeDocReview
  writer: FakeWikiWriter
}

function harness(options: Partial<WriteGateOptions> = {}): Harness {
  const drafts = new InMemoryDraftStore({
    now: () => CHAIN_OPENED_AT,
    newChainId: (() => {
      let issued = 0
      return () => `chain-${(issued += 1)}`
    })(),
  })
  const workspaces = new FakeWorkspacePort()
  const review = new FakeDocReview()
  const writer = new FakeWikiWriter()
  const service = new WriteGateService(
    drafts,
    workspaces,
    review,
    writer,
    new FakeWriteCorpus(),
    new AuditStore(),
    { grantSecret: SECRET, now: () => NOW, ...options },
  )
  return { service, workspaces, review, writer }
}

ucScenario(
  {
    uc: 'UC-KNOW-31',
    anchor: 'cf5a48e3',
    scenario: 'The first import of a page passes the draft chain',
  },
  async () => {
    // "Given the first import of a page from the source store / When the import reaches the wiki /
    // Then the draft chain gates the import / And the wiki records the origin of the page"
    // (:887-890).
    const { service, workspaces, review, writer } = harness()
    const chain = await service.openChain({ wiki: WIKI, actor: IMPORTER })
    const draft = await draftedIn(service, chain.chain, IMPORTER)

    // A draft comes back, and it is the ordinary draft of this package: the diff, the base it
    // applies to, and an id that is the content hash over the three
    // (`write-shapes.ts`'s `Draft`). Nothing about the import gives it a shape of its own.
    expect(draft.wiki).toBe(WIKI)
    expect(draft.base).toBe(BASE)
    expect(draft.patch).toBe(workspaces.material.patch)
    expect(draft.id).toBe(draftId(WIKI, BASE, workspaces.material.patch))

    // An import is a DIFF like any other, which is the whole reason it needs no second path (plan
    // 5.1): the first import of a page is an added file, and that is all the classifier is handed.
    expect(draft.files).toEqual([
      { path: IMPORT_PAGE, kind: 'added', addedLines: 8, removedLines: 0 },
    ])

    // It is classified, and the class is FORCED because the imported page lands in L3. So the
    // import is gated by the same forced class every other change to a rule layer is
    // (`UC-KNOW-12`), and no confirmation of an import is skipped for being an import.
    expect(draft.class).toEqual({
      kind: 'forced',
      reasons: [{ kind: 'rule-layer', path: IMPORT_PAGE, layer: 'L3' }],
    })

    // The mechanical checks RAN on it and found nothing: the page declares mirrored and names its
    // origin, so it satisfies the copy-state check, and mirrored pages owe no code-path record.
    expect(draft.checks).toEqual([])

    // "Then the draft chain gates the import": the importer alone cannot have it written. The
    // reasons travel with the refusal, so the person is asked about the page the import creates.
    const unconfirmed = await service.authorize({
      chain: chain.chain,
      id: draft.id,
      actor: IMPORTER,
    })
    expect(unconfirmed).toEqual({
      kind: 'refused',
      refusal: {
        kind: 'needs-human-confirmation',
        reasons: [{ kind: 'rule-layer', path: IMPORT_PAGE, layer: 'L3' }],
        // Nothing was offered at all on this call, which is what the refusal now distinguishes from
        // a confirmation that was given and did not count.
        offered: 'none',
      },
    })
    expect(writer.requests).toEqual([])

    // And with the confirmation of the second party the import goes the rest of the same way: the
    // reviewer sees this draft, a grant is minted for this draft in this chain, and the writer is
    // handed exactly that pair. This is the "passes" of the scenario heading.
    const authorized = await service.authorize({
      chain: chain.chain,
      id: draft.id,
      actor: PERSON,
      confirmedBy: PERSON,
    })
    expect(authorized.kind).toBe('authorized')
    expect(review.reviewed).toContain(draft.id)
    if (authorized.kind !== 'authorized') throw new Error('unreachable')

    const written = await service.confirm({
      chain: chain.chain,
      id: draft.id,
      actor: PERSON,
      grant: authorized.grant,
    })
    expect(written).toEqual({ kind: 'written', commit: 'a1b2c3d', grantId: 'receipt-1' })
    expect(writer.requests).toHaveLength(1)
    expect(writer.requests[0].draft.id).toBe(draft.id)
    expect(writer.requests[0].grant).toBe(authorized.grant)

    // "And the wiki records the origin of the page" (:890). The same import with the origin left
    // out is a copy-state finding on that page, and the gate refuses it before the reviewer is
    // asked, so an import that records no origin does not become a wiki page. The pair is what
    // makes this an assertion about the check rather than about the fixture: a check that never ran
    // would report clean in both directions.
    const second = harness()
    second.workspaces.material = importMaterial(false)
    const originless = await second.service.openChain({ wiki: WIKI, actor: IMPORTER })
    const flagged = await draftedIn(second.service, originless.chain, IMPORTER)

    expect(flagged.checks).toEqual([
      {
        check: 'copy-state',
        page: IMPORT_PAGE,
        detail:
          'the page declares the copy state "mirrored" but no origin, so it names nothing to ' +
          'refresh from or to correct',
      },
    ])
    const refused = await second.service.authorize({
      chain: originless.chain,
      id: flagged.id,
      actor: PERSON,
      confirmedBy: PERSON,
    })
    expect(refused).toEqual({
      kind: 'refused',
      refusal: {
        kind: 'mechanical-check',
        check: 'copy-state',
        detail:
          `${IMPORT_PAGE}: the page declares the copy state "mirrored" but no origin, so it ` +
          'names nothing to refresh from or to correct',
        // The one finding on this draft, counted so the reader knows this fix ends it.
        of: 1,
      },
    })
    expect(second.review.reviewed).toEqual([])
    expect(second.writer.requests).toEqual([])
  },
)

// The import the chain declares (`ChainRecord.imports`) is what lets `copy-state` see a FIRST import:
// at that moment the page declares nothing, so the page itself cannot say it is a copy. Without the
// declaration the same page reads as an original, which is the case the opener's list exists for.
it('refuses a first import that declares nothing once the chain names it an import', async () => {
  const content = IMPORT_BODY.join('\n')
  const material: WorkspaceMaterial = {
    wiki: WIKI,
    base: BASE,
    patch: importPatch(content),
    pages: [{ path: IMPORT_PAGE, content }],
  }
  const copyState = (draft: Draft) => draft.checks.filter((check) => check.check === 'copy-state')

  const named = harness()
  named.workspaces.material = material
  const declared = await named.service.openChain({
    wiki: WIKI,
    actor: IMPORTER,
    imports: [IMPORT_PAGE],
  })
  expect(copyState(await draftedIn(named.service, declared.chain, IMPORTER))).toEqual([
    {
      check: 'copy-state',
      page: IMPORT_PAGE,
      detail: 'the page is a recorded import and declares neither a copy state nor an origin',
    },
  ])

  const unnamed = harness()
  unnamed.workspaces.material = material
  const plain = await unnamed.service.openChain({ wiki: WIKI, actor: IMPORTER })
  expect(copyState(await draftedIn(unnamed.service, plain.chain, IMPORTER))).toEqual([])
})

// The seam of the pending scenario below, present and deliberately UNCLAIMED. It is worth having:
// it is the half of "Imported text that misses the guidelines does not land" that this package
// actually owns, namely that a refusing verdict from the `DocReviewPort` ends the draft and mints
// nothing. What it does not show is that a guideline violation was DETECTED, which is why the
// scenario itself stays pending.
it('stops an import that the doc-review agent refuses, and mints nothing for it', async () => {
  const { service, review, writer } = harness()
  review.verdict = { kind: 'refused', detail: 'the imported text states no scope' }

  const chain = await service.openChain({ wiki: WIKI, actor: IMPORTER })
  const draft = await draftedIn(service, chain.chain, IMPORTER)

  // Confirmed by the second party, so the refusal can only come from the review: the gate stops at
  // the first reason and the review is ordered ahead of the confirmation anyway (`write-gate.ts`),
  // but a case that left the confirmation out would not tell the two refusals apart.
  const outcome = await service.authorize({
    chain: chain.chain,
    id: draft.id,
    actor: PERSON,
    confirmedBy: PERSON,
  })

  expect(outcome).toEqual({
    kind: 'refused',
    refusal: { kind: 'review-refused', detail: 'the imported text states no scope' },
  })
  // A refusal that handed out a grant would be a refusal in name only, since the grant is the
  // credential for one write (:238-243).
  expect(outcome).not.toHaveProperty('grant')
  expect(writer.requests).toEqual([])
})

// `WP-40.6` claims this now that it can mean it. The refusal below is produced by the guideline
// checks reading the imported text, not by a stub that returns `refused` for everything: the import
// carries a marketing adjective and a British spelling, and the finding names which.
ucScenario(
  {
    uc: 'UC-KNOW-31',
    anchor: '76c13043',
    scenario: 'Imported text that misses the guidelines does not land',
  },
  () => {
    const imported = {
      wiki: 'w',
      path: 'imported-page.md',
      layer: 'L5' as const,
      content: 'A seamless import. The colour is fixed.',
    }
    const findings = runMechanicalChecks({ drafted: [imported], corpus: [] })
    expect(findings.map((f) => f.check)).toEqual(
      expect.arrayContaining(['banned-words', 'term-variants']),
    )

    // The draft that carries these findings: local to this scenario rather than a file-level
    // helper, so nothing outside it comes to depend on a shape built for one case.
    const draft = {
      chain: 'c',
      id: 'd',
      wiki: 'w',
      base: 'b',
      patch: '',
      files: [],
      pages: [],
      rounds: 0,
      reviewRounds: 0,
      class: { kind: 'free' as const },
      checks: findings,
      capped: false,
      createdAt: '2026-09-11T00:00:00.000Z',
    }
    // A non-empty finding list refuses one step before the review, so the page does not land.
    expect(decideWrite({ draft, hasGrant: true, humanConfirmed: true })).toMatchObject({
      kind: 'refused',
      refusal: { kind: 'mechanical-check' },
    })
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
