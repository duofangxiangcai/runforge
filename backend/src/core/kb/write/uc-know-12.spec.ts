import { ucScenario } from '../../testing/uc-scenario'
import { AuditStore } from '../../audit/audit.store'
import { InMemoryKbStore } from '../in-memory-kb-store'
import { KbIndex } from '../kb-index'
import { parseUnifiedDiff } from './diff'
import { assembleDraft } from './draft'
import { InMemoryDraftStore } from './draft-store'
import { classifyDraft } from './forced-class'
import { DEFAULT_LAYER_RULES } from './layer'
import { KbStoreWriteCorpus } from './write-corpus'
import { decideWrite, renderRefusal } from './write-gate'
import { WriteGateService } from './write-gate.service'
import { verifyWriteGrant } from './write-grant'
import type {
  DocReviewPort,
  DocReviewRequest,
  Draft,
  DraftPage,
  Layer,
  ReviewVerdict,
  WikiWriteOutcome,
  WikiWriteRequest,
  WikiWriterPort,
  WorkspaceMaterial,
  WriteDecision,
  WriteWorkspace,
  WriteWorkspacePort,
} from './write-shapes'

// `UC-KNOW-12`, "As a knowledge-base reader, I never see a removal or a rule change land without a
// person confirming it, so that what governs my work never shifts unconfirmed". Three scenarios,
// all three claimed here (know-knowledge-and-context-architecture.md:305-336).
//
// The use-case's own boundary decides what these claims are about: "UC-KNOW-29 covers the decision
// of the person, so this use-case covers the forcing by the harness" (:316-317). So each claim runs
// the two functions that do the forcing, and runs the real ones: `classifyDraft` decides the class
// from every path in the diff, and `decideWrite` decides what the class costs. The third scenario
// additionally goes through `WriteGateService` end to end, because "Then the harness writes the
// change" is a statement about the path a caller actually takes and not about a return value.
//
// The diffs below are real unified diffs read by the real `parseUnifiedDiff`, rather than
// hand-written `DiffFile` literals. That is the point of the removal cases: what makes a
// modification a removal is its line COUNTS (`forced-class.ts:removesInformation`), and counts
// invented by this spec would be this spec agreeing with itself.

const WIKI = 'general-wiki'
// L2 lives in each project's wiki while the general rules live in `general-wiki` (`layer.ts:60-70`),
// so which wiki a `memory.md` sits in is what makes it L1 or L2. Both spellings are needed to cover
// all three rule layers.
const PROJECT_WIKI = 'projects/sampleapp'
const BASE = '9f1c0d4e2b6a8c7d5e3f1a0b9c8d7e6f5a4b3c2d'
const CHAIN = 'chain-1'
const CREATED_AT = '2026-09-09T10:00:00.000Z'
const SECRET = 'the-wiki-write-secret'
const NOW = 1_770_000_000_000
// The caller over the workbench interface, which is a session and not the deciding person, and the
// second party that decides (`know-knowledge-and-context-architecture.md:833-835`).
const AGENT = 'documentation-agent'
const PERSON = 'malte'

// ---------------------------------------------------------------------------------------------
// The drafts, as diffs
// ---------------------------------------------------------------------------------------------

// An L5 page that ONLY ADDS, which is the corpus's own free case (:333) and the contrast every
// forced case below is measured against. It carries a code-path record because L5 owes one
// (`checks/code-path-record.ts`), so it also passes the mechanical checks when the service runs it.
const RETRO_PAGE = 'notes/retro.md'
const RETRO_LINES = [
  '---',
  'code-paths:',
  "  - 'ai-workbench:backend/src/core/kb/write/**'",
  '---',
  '# Retro',
  '',
  'the retro notes say what the team changed last week',
]
const RETRO_CONTENT = `${RETRO_LINES.join('\n')}\n`
const RETRO_ADDED = [
  `diff --git a/${RETRO_PAGE} b/${RETRO_PAGE}`,
  'new file mode 100644',
  'index 0000000..2222222',
  '--- /dev/null',
  `+++ b/${RETRO_PAGE}`,
  `@@ -0,0 +1,${RETRO_LINES.length} @@`,
  ...RETRO_LINES.map((line) => `+${line}`),
  '',
].join('\n')

// A deleted page: the first shape a removal takes, and the only one where the page is gone.
const GONE_PAGE = 'notes/gone.md'
const GONE_REMOVED = [
  `diff --git a/${GONE_PAGE} b/${GONE_PAGE}`,
  'deleted file mode 100644',
  'index 1111111..0000000',
  `--- a/${GONE_PAGE}`,
  '+++ /dev/null',
  '@@ -1,1 +0,0 @@',
  '-a paragraph that leaves the wiki today',
  '',
].join('\n')

// The second shape, and the one a class decision reading `kind` alone would miss: the page SURVIVES
// and a line of it does not. It is an L5 page, so the only forced reason it can carry is the
// removal, which is what makes this case a statement about removals rather than about layers.
const TRIMMED_CONTENT = '# Retro\nthe sentence that stays\n'
const RETRO_TRIMMED = [
  `diff --git a/${RETRO_PAGE} b/${RETRO_PAGE}`,
  'index 1111111..2222222 100644',
  `--- a/${RETRO_PAGE}`,
  `+++ b/${RETRO_PAGE}`,
  '@@ -1,3 +1,2 @@',
  ' # Retro',
  '-the sentence that leaves the page today',
  ' the sentence that stays',
  '',
].join('\n')

// The rule layers, each an ADDITION, so nothing forces them except the layer they are in. An
// addition is deliberate: a new guideline page is a change to L3 exactly as an edit to an existing
// one is (`forced-class.ts`), and reading "change" as "edit" would let the whole rule layer be
// written unconfirmed one new page at a time.
const MEMORY_PAGE = 'memory.md'
const MEMORY_CONTENT = '# Memory\nthe rule every future session reads\n'
const MEMORY_APPENDED = [
  `diff --git a/${MEMORY_PAGE} b/${MEMORY_PAGE}`,
  'index 1111111..2222222 100644',
  `--- a/${MEMORY_PAGE}`,
  `+++ b/${MEMORY_PAGE}`,
  '@@ -1,1 +1,2 @@',
  ' # Memory',
  '+the rule every future session reads',
  '',
].join('\n')

const GUIDELINE_PAGE = 'guidelines/node.md'
const GUIDELINE_CONTENT = '# Node\nno semicolons\n'
const GUIDELINE_ADDED = [
  `diff --git a/${GUIDELINE_PAGE} b/${GUIDELINE_PAGE}`,
  'new file mode 100644',
  'index 0000000..2222222',
  '--- /dev/null',
  `+++ b/${GUIDELINE_PAGE}`,
  '@@ -0,0 +1,2 @@',
  '+# Node',
  '+no semicolons',
  '',
].join('\n')

// ---------------------------------------------------------------------------------------------
// The two real functions under claim
// ---------------------------------------------------------------------------------------------

// A draft the way the chain assembles one: the real parser reads the diff, the real classifier
// decides the class from every path in it, and the real `assembleDraft` refuses any material that
// does not describe itself. `checks` is empty because the mechanical checks are a different
// deliverable and a different use-case: what this use-case forces is the CLASS, and a finding in
// the list would stop the gate one step earlier than the class ever gets read (`write-gate.ts`).
function draftOf(wiki: string, patch: string, pages: DraftPage[] = []): Draft {
  return assembleDraft({
    chain: CHAIN,
    material: { wiki, base: BASE, patch, pages },
    class: classifyDraft(wiki, parseUnifiedDiff(patch), DEFAULT_LAYER_RULES),
    checks: [],
    rounds: 0,
    reviewRounds: 0,
    capped: false,
    createdAt: CREATED_AT,
  })
}

// What the gate answers about a draft when the ONLY variable is whether a person confirmed it. The
// review approves and the grant is present, so any refusal that comes back is the forced class and
// nothing else: the gate stops at the first reason, so a refusal of another kind would be a
// different sentence than the one being claimed.
function gateSees(draft: Draft, humanConfirmed: boolean) {
  return decideWrite({ draft, review: { kind: 'approved' }, humanConfirmed, hasGrant: true })
}

// ---------------------------------------------------------------------------------------------
// The chain, for the one claim that has to reach a write
// ---------------------------------------------------------------------------------------------

class ApprovingDocReview implements DocReviewPort {
  // The production binding refuses by name until `WP-40.6` provides the reviewer
  // (`doc-review.port.ts:30-38`), so an approving reviewer is what makes "the harness writes the
  // change" reachable at all. It is the third scenario's Given and not a hole in the gate: the
  // class decision this use-case is about runs after the review either way (`write-gate.ts`).
  async review(_request: DocReviewRequest): Promise<ReviewVerdict> {
    return { kind: 'approved' }
  }
}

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

// A workspace that hands over material this spec chose, instead of a git clone. The real one is
// exercised by `git-workspace.spec.ts` and by the claim on `UC-KNOW-9`; what this use-case needs
// from it is only that a diff arrives, and a fake keeps the diff visible at the case that depends
// on it (plan section 6: a claim may use a fixture where the honest claim needs one).
class FakeWorkspacePort implements WriteWorkspacePort {
  constructor(private readonly material: WorkspaceMaterial) {}

  async open(wiki: string, chain: string): Promise<WriteWorkspace> {
    return new FakeWorkspace(chain, wiki, BASE, `/srv/kb-write/${chain}`, () => this.material)
  }
}

// The writer, faked here for one reason: "Then the harness writes the change" is a claim about the
// harness handing an authorized draft to the write channel under a grant, and the channel's own
// behaviour is D6's (`gitlab-wiki-writer.spec.ts`) and the `UC-KNOW-9` claim's. What this fake
// records is what the harness handed it, which is exactly the half this use-case owns.
class FakeWikiWriter implements WikiWriterPort {
  readonly requests: WikiWriteRequest[] = []

  async write(request: WikiWriteRequest): Promise<WikiWriteOutcome> {
    this.requests.push(request)
    return { kind: 'written', commit: 'c0ffee1', grantId: 'receipt-1' }
  }
}

function chain(material: WorkspaceMaterial): {
  service: WriteGateService
  writer: FakeWikiWriter
  audit: AuditStore
} {
  const writer = new FakeWikiWriter()
  const audit = new AuditStore()
  const service = new WriteGateService(
    new InMemoryDraftStore({ newChainId: () => CHAIN }),
    new FakeWorkspacePort(material),
    new ApprovingDocReview(),
    writer,
    // The real corpus reader over an empty store, so the real mechanical checks run against the
    // real thing they read: a deployment today holds no wiki page either, because no source reader
    // ingests a wiki yet (`write-corpus.ts:19-28`).
    new KbStoreWriteCorpus(new InMemoryKbStore(new KbIndex()), DEFAULT_LAYER_RULES),
    audit,
    { grantSecret: SECRET, now: () => NOW, layerRules: DEFAULT_LAYER_RULES },
  )
  return { service, writer, audit }
}

// The first draft of a chain, which is what these claims classify. `draft` answers a `DraftOutcome`
// rather than a `Draft`, because the round budget of `UC-KNOW-30` is spent by every draft after the
// first (`write-shapes.ts`), and the first one is free. So a `capped` answer here is the fixture
// failing rather than the claim, and it is raised as one: a claim that quietly read a capped outcome
// would assert the forced classes of this use-case against a draft that does not exist.
async function firstDraftIn(
  service: WriteGateService,
  chain: string,
  actor: string,
): Promise<Draft> {
  const outcome = await service.draft({ chain, actor })
  if (outcome.kind !== 'drafted') {
    throw new Error(
      `the first draft of a chain is free, so an answer of "${outcome.kind}" is the fixture failing`,
    )
  }
  return outcome.draft
}

// ---------------------------------------------------------------------------------------------
// The claims
// ---------------------------------------------------------------------------------------------

ucScenario(
  { uc: 'UC-KNOW-12', anchor: '0c14bb00', scenario: 'A removal waits for a human confirmation' },
  () => {
    // "Every removal is forced, because the ramifications report is owed to a person before the
    // removal and no gate afterwards replaces it" (:311-313). Both shapes a removal takes are
    // covered, because a classifier that read the change KIND alone would catch the first and miss
    // the second, and the second is the commoner one by far: most rules are deleted a line at a
    // time out of a page that survives.
    const deleted = draftOf(WIKI, GONE_REMOVED)
    expect(deleted.class).toEqual({
      kind: 'forced',
      reasons: [{ kind: 'removal', path: GONE_PAGE, removes: 'page' }],
    })

    const trimmed = draftOf(WIKI, RETRO_TRIMMED, [{ path: RETRO_PAGE, content: TRIMMED_CONTENT }])
    // One removed line out of three, and the page is still there. The forced reason names the page
    // a person has to look at, which is the least the ramifications report of `UC-KNOW-29` needs to
    // be about (`write-gate.ts:renderReason`).
    expect(trimmed.files).toEqual([
      { path: RETRO_PAGE, kind: 'modified', addedLines: 0, removedLines: 1 },
    ])
    expect(trimmed.class).toEqual({
      kind: 'forced',
      reasons: [{ kind: 'removal', path: RETRO_PAGE, removes: 'text' }],
    })

    // "When the caller authorizes the write / Then the harness refuses the write without a human
    // confirmation" (:322-323). Refused for both shapes, and refused with the reason attached, so
    // the caller can say what a person is being asked about.
    // The expected reasons are written out rather than read back off `draft.class`: a case that
    // echoes its own subject passes whatever the classifier answered, which is precisely what
    // these two lines exist to pin down.
    const forced = [
      { draft: deleted, reasons: [{ kind: 'removal', path: GONE_PAGE, removes: 'page' }] },
      { draft: trimmed, reasons: [{ kind: 'removal', path: RETRO_PAGE, removes: 'text' }] },
    ]
    for (const { draft, reasons } of forced) {
      expect(gateSees(draft, false)).toEqual({
        kind: 'refused',
        refusal: { kind: 'needs-human-confirmation', reasons },
      })
      // And with the confirmation the same draft passes, which is what makes the refusal a wait
      // rather than a ban: the confirmation grants the write (:311).
      expect(gateSees(draft, true)).toEqual({ kind: 'allowed' })
    }

    // The two shapes reach the person as two different sentences, and that is part of this claim
    // rather than a rendering detail: the ramifications report is owed BEFORE the removal
    // (:311-313), and a person deciding whether a page may disappear decides something else than a
    // person deciding whether a page may lose a line. Rendered as "it removes X", the trimmed page
    // read as the deleted one, which is the commoner of the two by far.
    const [deletedRefusal, trimmedRefusal] = forced.map(({ draft }) => gateSees(draft, false))
    const sentence = (decision: WriteDecision): string =>
      decision.kind === 'refused' ? renderRefusal(decision.refusal) : ''
    expect(sentence(deletedRefusal)).toContain(`it deletes the page "${GONE_PAGE}"`)
    expect(sentence(trimmedRefusal)).toContain(`it deletes text from "${RETRO_PAGE}"`)

    // The contrast that keeps the claim honest: the free case is a draft that ONLY ADDS (:333), so
    // the refusal above has to be the removal and not the gate refusing every draft it sees.
    const addition = draftOf(WIKI, RETRO_ADDED, [{ path: RETRO_PAGE, content: RETRO_CONTENT }])
    expect(addition.class).toEqual({ kind: 'free' })
    expect(gateSees(addition, false)).toEqual({ kind: 'allowed' })
  },
)

ucScenario(
  {
    uc: 'UC-KNOW-12',
    anchor: 'de4dbd14',
    scenario: 'A change to a rule layer waits for a human confirmation',
  },
  () => {
    // "Every change to L1, L2 or L3 is forced, because these are rules and not facts, they enter
    // every future session, and a wrong one governs work that nobody has started yet" (:313-315).
    // All three, because the three are three different pages in two different wikis and a rule
    // table that answered any one of them L5 would take that whole layer past this confirmation
    // (`layer.ts:parseLayerRules` refuses an empty table for the same reason).
    const cases: { wiki: string; patch: string; page: string; content: string; layer: Layer }[] = [
      {
        wiki: WIKI,
        patch: MEMORY_APPENDED,
        page: MEMORY_PAGE,
        content: MEMORY_CONTENT,
        layer: 'L1',
      },
      {
        wiki: PROJECT_WIKI,
        patch: MEMORY_APPENDED,
        page: MEMORY_PAGE,
        content: MEMORY_CONTENT,
        layer: 'L2',
      },
      {
        wiki: WIKI,
        patch: GUIDELINE_ADDED,
        page: GUIDELINE_PAGE,
        content: GUIDELINE_CONTENT,
        layer: 'L3',
      },
    ]

    for (const one of cases) {
      const draft = draftOf(one.wiki, one.patch, [{ path: one.page, content: one.content }])
      // Nothing is removed in any of the three, so the layer is the only thing that can force
      // them. That is what makes each case a statement about its layer rather than about a deletion
      // that happened to be in the same diff.
      expect(draft.files.every((file) => file.removedLines === 0)).toBe(true)
      expect(draft.class).toEqual({
        kind: 'forced',
        reasons: [{ kind: 'rule-layer', path: one.page, layer: one.layer }],
      })
      expect(gateSees(draft, false)).toEqual({
        kind: 'refused',
        refusal: {
          kind: 'needs-human-confirmation',
          reasons: [{ kind: 'rule-layer', path: one.page, layer: one.layer }],
        },
      })
      expect(gateSees(draft, true)).toEqual({ kind: 'allowed' })
    }
  },
)

ucScenario(
  {
    uc: 'UC-KNOW-12',
    anchor: '582ee267',
    scenario: 'An addition to the knowledge layer needs no forced confirmation',
  },
  async () => {
    // "An addition to L5 stays the call of the caller; without a forced class the words where
    // required collapse into never" (:315-317). So this scenario is the one that has to reach a
    // write: a gate that refused everything would satisfy the other two scenarios perfectly and
    // would be useless, and "Then the harness writes the change" (:335) is the sentence that says
    // so. It therefore runs through the service, with no confirmation given anywhere.
    const material: WorkspaceMaterial = {
      wiki: WIKI,
      base: BASE,
      patch: RETRO_ADDED,
      pages: [{ path: RETRO_PAGE, content: RETRO_CONTENT }],
    }
    const { service, writer, audit } = chain(material)

    const opened = await service.openChain({ wiki: WIKI, actor: AGENT })
    const draft = await firstDraftIn(service, opened.chain, AGENT)
    expect(draft.class).toEqual({ kind: 'free' })
    // The real mechanical checks ran and found nothing, which matters to this claim rather than
    // being incidental: a finding would refuse the draft one step BEFORE the class is read
    // (`write-gate.ts`), and the claim would then be green while proving nothing about L5.
    expect(draft.checks).toEqual([])

    // No `confirmedBy`, because the point of the scenario is that none is needed. The caller is the
    // party that opened the chain and it authorizes its own addition, which is what "stays the call
    // of the caller" means.
    const authorized = await service.authorize({ chain: opened.chain, id: draft.id, actor: AGENT })
    if (authorized.kind !== 'authorized') {
      throw new Error(`the gate refused an L5 addition: ${JSON.stringify(authorized)}`)
    }
    expect(verifyWriteGrant(authorized.grant, SECRET, NOW)?.draftId).toBe(draft.id)

    // "Then the harness writes the change": the draft reaches the write channel, under the grant
    // this call minted and naming this draft in this chain.
    const written = await service.confirm({
      chain: opened.chain,
      id: draft.id,
      actor: AGENT,
      grant: authorized.grant,
    })
    expect(written).toEqual({ kind: 'written', commit: 'c0ffee1', grantId: 'receipt-1' })
    expect(writer.requests).toHaveLength(1)
    expect(writer.requests[0].draft.id).toBe(draft.id)
    expect(writer.requests[0].grant).toBe(authorized.grant)
    // Both decisions are recorded, and both as `ok`. A harness that wrote the change without
    // recording that it decided to would leave the reader of the audit log unable to tell an
    // unconfirmed L5 addition from an unauthorized one.
    expect(audit.list().map((row) => [row.action, row.outcome])).toEqual([
      ['kb.write.authorize', 'ok'],
      ['kb.write.confirm', 'ok'],
    ])
  },
)

// ---------------------------------------------------------------------------------------------
// The fail-closed case, deliberately unclaimed
// ---------------------------------------------------------------------------------------------

// No `ucScenario` on this one, and that is not an omission. The decision of the person is
// `UC-KNOW-29`, which is human-verified: `verdict/consistency.ts:61-76` refuses a claim of either
// kind on such a row, so a claim here would turn the runner red rather than record anything. The
// test belongs in this file all the same, because it is the hole that would make all three claims
// above worthless: a forced class refused only until the caller types a name into a field is a
// forced class in name only.
describe('UC-KNOW-12, fail-closed: who the confirmation has to come from', () => {
  const removal: WorkspaceMaterial = {
    wiki: WIKI,
    base: BASE,
    patch: GONE_REMOVED,
    // No page, because a removed page has no content left to check (`write-shapes.ts:58-59`).
    pages: [],
  }

  it('never lets the caller that names itself as the confirming party satisfy a forced class', async () => {
    const { service, writer } = chain(removal)
    const opened = await service.openChain({ wiki: WIKI, actor: AGENT })
    const draft = await firstDraftIn(service, opened.chain, AGENT)
    expect(draft.class.kind).toBe('forced')

    // The party that opened the chain, naming itself. This is the two-party rule read backwards:
    // "over the workbench interface the caller and the deciding person are two parties, which is
    // the case the forced classes exist for"
    // (know-knowledge-and-context-architecture.md:833-835). A caller that could confirm its own
    // draft would grant its own write, and every forced class of this use-case would be decorative.
    expect(
      await service.authorize({
        chain: opened.chain,
        id: draft.id,
        actor: AGENT,
        confirmedBy: AGENT,
      }),
    ).toEqual({
      kind: 'refused',
      refusal: {
        kind: 'needs-human-confirmation',
        reasons: [{ kind: 'removal', path: GONE_PAGE, removes: 'page' }],
        // The cause, so the refusal says what this caller does about it: a second person has to
        // read the draft. Naming it is what keeps the refusal from reading as "send the field
        // again", which is the one thing that cannot work here.
        offered: 'the-opener',
      },
    })

    // And a name that is not the party MAKING the call is a claim rather than a confirmation, in
    // both directions: the corpus makes the confirmation the deciding person's own act ("That
    // person reads the draft ... and the confirmation grants the write", :831-835), so nobody
    // confirms on anybody's behalf.
    expect(
      (
        await service.authorize({
          chain: opened.chain,
          id: draft.id,
          actor: AGENT,
          confirmedBy: PERSON,
        })
      ).kind,
    ).toBe('refused')
    expect(
      (
        await service.authorize({
          chain: opened.chain,
          id: draft.id,
          actor: PERSON,
          confirmedBy: AGENT,
        })
      ).kind,
    ).toBe('refused')

    // Nothing reached the write channel through any of the three.
    expect(writer.requests).toEqual([])

    // A second party, confirming by CALLING under the identity the route authenticated, is the one
    // shape that works. Without this half the case would be satisfied by a gate that refuses every
    // forced draft forever, which no person could ever confirm.
    const authorized = await service.authorize({
      chain: opened.chain,
      id: draft.id,
      actor: PERSON,
      confirmedBy: PERSON,
    })
    expect(authorized.kind).toBe('authorized')
  })
})
