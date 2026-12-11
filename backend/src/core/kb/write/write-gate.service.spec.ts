import { AuditStore } from '../../audit/audit.store'
import { MalformedPatchError } from './diff'
import { DraftMaterialError, EmptyDraftError } from './draft'
import { GENERAL_WIKI } from './layer'
import { UnknownChainError, InMemoryDraftStore } from './draft-store'
// The conflict a refresh reports. It is the git adapter's class because the seam has nowhere to put
// it: `WriteWorkspace.refresh` answers `{ head }` (`write-shapes.ts`), so the paths travel as a
// named throw (`git-workspace.errors.ts`).
import {
  DraftBaseUnreachableError,
  WorkspaceConflictError,
  WorkspaceDirectoryMissingError,
} from './git-workspace.errors'
import { verifyWriteGrant } from './write-grant'
import {
  ForeignChainError,
  UnknownDraftError,
  WriteGateService,
  WorkspaceGoneError,
  type RefreshOutcome,
  type WriteGateOptions,
} from './write-gate.service'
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
import { DEFAULT_FEEDBACK_CAP, DOC_REVIEW_ROUND_CAP, WRITE_GRANT_TTL_MS } from './write-shapes'

// D4's impure half (WP-39.6): the service that runs the draft chain. It holds the workspace,
// assembles the draft, counts the rounds, asks the reviewer, decides with `decideWrite`, mints the
// grant, audits the verdict and hands the confirmed write to the writer port.
//
// This is a GATE, so the tests that matter here are the ones where failing OPEN would be the hole.
// Five of them, and each says which hole it closes at the case itself:
//
//   * a caller that confirms its own draft is NOT the two parties `UC-KNOW-29` needs
//     (know-knowledge-and-context-architecture.md:833-835), so a forced draft stays refused;
//   * a `confirmedBy` naming somebody who is not the party MAKING the call is a claim rather than a
//     confirmation, because the corpus makes the confirmation that person's act ("That person reads
//     the draft ... and the confirmation grants the write", :831-835);
//   * a chain belongs to the party that opened it, so `draft`, `feedback` and `dispose` refuse a
//     stranger holding its id, and a refused feedback spends no round;
//   * a mechanical finding refuses BEFORE the reviewer is asked, and the finding comes out of the
//     corpus port, so a gate that skipped the corpus read would report a clean draft for a rule
//     copied out of a guideline page (`UC-KNOW-28`);
//   * a refused authorize mints NOTHING, because a grant is the credential for one write
//     (`:238-243`) and a refusal that handed one out would be a refusal in name only.
//
// The fakes are written here rather than pulled from a helper: what each one answers is the input of
// the case, and a shared fake would hide which answer the case depends on. `InMemoryDraftStore` and
// `AuditStore` are the real ones, so the round counts and the audit rows are the real behaviour.

const WIKI = 'general-wiki'
const BASE = '9f1c0d4e2b6a8c7d5e3f1a0b9c8d7e6f5a4b3c2d'
// The server-owned directory the workspaces live under, and each chain's clone is a directory named
// after the chain inside it, which is what `GitWriteWorkspacePort.open` does in `git-workspace.ts`
// (`resolve(root, chain)`; cited by name rather than by line, because that file is being edited
// alongside this one and a line number would go stale).
// The root is a real string here rather than a placeholder, because the case below asserts that two
// chains never get one directory.
const WORKSPACES_ROOT = '/srv/example-workbench/kb-write'
// The caller: over the workbench interface this is the party that opens the chain, and it is NOT the
// deciding person (`UC-KNOW-29`, :833-835).
const AGENT = 'documentation-agent'
// The deciding person, a second party.
const PERSON = 'malte'
// A third party: a name that can be written into `confirmedBy` by somebody who is not that person.
// It exists because a confirmation is the ACT of the deciding person ("That person reads the draft
// ... and the confirmation grants the write", know-knowledge-and-context-architecture.md:831-835),
// so a name in a field is not a confirmation unless the party making the call bears it.
const THIRD = 'chen'
const SECRET = 'the-wiki-write-secret'
// A fixed clock, so the grant's expiry is an assertion rather than a race.
const NOW = 1_770_000_000_000
const CREATED_AT = new Date(NOW).toISOString()
const CHAIN_OPENED_AT = '2026-09-09T08:00:00.000Z'

// An L5 page that passes all three mechanical checks: it owes a code-path record and carries one,
// it declares no half of a copy state, and its one comparable line is not in the corpus below.
const FREE_PAGE = 'notes/retro.md'
const FREE_LINE = 'the retro notes say what the team changed last week'
const FREE_CONTENT = [
  '---',
  'code-paths:',
  "  - 'ai-workbench:backend/src/core/kb/**'",
  '---',
  '# Retro',
  '',
  FREE_LINE,
  '',
].join('\n')

// Addition only, because a removed line is a forced draft whatever else the diff says
// (`forced-class.ts:removesInformation`). The hunk counts have to match the body exactly, or
// `parseUnifiedDiff` refuses the patch.
const FREE_PATCH = [
  `diff --git a/${FREE_PAGE} b/${FREE_PAGE}`,
  'index 1111111..2222222 100644',
  `--- a/${FREE_PAGE}`,
  `+++ b/${FREE_PAGE}`,
  '@@ -1,1 +1,2 @@',
  ' # Retro',
  `+${FREE_LINE}`,
  '',
].join('\n')

// A second free draft in the same workspace, which is what a feedback round produces.
const REVISED_LINE = 'the retro notes now say what the team decided to change next week'
const REVISED_PATCH = [
  `diff --git a/${FREE_PAGE} b/${FREE_PAGE}`,
  'index 1111111..3333333 100644',
  `--- a/${FREE_PAGE}`,
  `+++ b/${FREE_PAGE}`,
  '@@ -1,1 +1,2 @@',
  ' # Retro',
  `+${REVISED_LINE}`,
  '',
].join('\n')

// A deletion. It carries no page, because a removed page has no content left to check
// (`write-shapes.ts:58-59`), which is also why this material needs no front matter to pass.
const REMOVED_PAGE = 'notes/gone.md'
const REMOVAL_PATCH = [
  `diff --git a/${REMOVED_PAGE} b/${REMOVED_PAGE}`,
  'deleted file mode 100644',
  'index 1111111..0000000',
  `--- a/${REMOVED_PAGE}`,
  '+++ /dev/null',
  '@@ -1,1 +0,0 @@',
  '-a paragraph that leaves the wiki today',
  '',
].join('\n')

// The rule that MOVES between layers in the overlay cases below. Long enough and wordy enough to
// clear the duplicate check's two size gates (`checks/literal-duplicate.ts`), or the line would be
// skipped as a cross-reference and every one of those cases would pass without the check ever
// looking at it.
const MOVED_RULE = 'a page that states a rule names the code paths that rule governs'
// L3 under `DEFAULT_LAYER_RULES`, which is what the service uses when no rule table is configured.
const GUIDELINE_PAGE = 'guidelines/node.md'

// The guideline page as the corpus holds it: it carries the rule today, which is what makes the
// draft below a MOVE rather than an addition.
const GUIDELINE_WITH_RULE: CorpusPage = {
  wiki: WIKI,
  path: GUIDELINE_PAGE,
  layer: 'L3',
  content: `# Node\n\n${MOVED_RULE}\n`,
}

// A PROJECT wiki, for the cross-wiki cases below. Everything above this line works inside `WIKI`,
// which is the general wiki, so a chain bound to it compares against one wiki and the cross-wiki
// read cannot be seen at all. `docs/knowledge-layers.md` puts the general rules and the global
// memory page in the general wiki and each project's own L2, L3 and L5 pages in that project's wiki,
// so the duplicate the architecture worries about most has its two halves in these two wikis.
const PROJECT_WIKI = 'ai-workbench'

// The same guideline page, in the GENERAL wiki. Same path as the project's own guideline page on
// purpose: `memory.md` and `guidelines/node.md` are page names every wiki has, which is why the
// corpus reader matches a document by the (wiki, path) pair and never by path alone.
const GENERAL_GUIDELINE_WITH_RULE: CorpusPage = {
  wiki: GENERAL_WIKI,
  path: GUIDELINE_PAGE,
  layer: 'L3',
  content: `# Node\n\n${MOVED_RULE}\n`,
}

// A project guideline page that RESTATES the general rule. It carries a code-path record because L3
// owes one, so the duplicate check is the only check that could speak about it.
const GUIDELINE_RESTATING_RULE = [
  '---',
  'code-paths:',
  "  - 'ai-workbench:backend/src/core/kb/**'",
  '---',
  '# Node',
  '',
  MOVED_RULE,
  '',
].join('\n')

const RESTATE_PATCH = [
  `diff --git a/${GUIDELINE_PAGE} b/${GUIDELINE_PAGE}`,
  'index 1111111..7777777 100644',
  `--- a/${GUIDELINE_PAGE}`,
  `+++ b/${GUIDELINE_PAGE}`,
  '@@ -1,1 +1,2 @@',
  ' # Node',
  `+${MOVED_RULE}`,
  '',
].join('\n')

// The guideline page as the draft leaves it when the rule is moved by EMPTYING the page rather than
// deleting it. It owes a code-path record (L3 owes one) and carries it, so the only finding this
// page could produce is the duplicate one under test.
const GUIDELINE_WITHOUT_RULE = [
  '---',
  'code-paths:',
  "  - 'ai-workbench:backend/src/core/kb/**'",
  '---',
  '# Node',
  '',
].join('\n')

// The L5 page after the rule landed on it. Same front matter as `FREE_CONTENT`, so it passes the
// two front-matter checks and the duplicate check is the only one left that can speak.
const RETRO_WITH_RULE = [
  '---',
  'code-paths:',
  "  - 'ai-workbench:backend/src/core/kb/**'",
  '---',
  '# Retro',
  '',
  MOVED_RULE,
  '',
].join('\n')

// The rule arrives on the L5 page. On its own this is an ADDITION, and the guideline page keeps its
// copy, which is the control case: the duplicate really is there and the check really reports it.
const ADD_RULE_HUNK = [
  `diff --git a/${FREE_PAGE} b/${FREE_PAGE}`,
  'index 1111111..4444444 100644',
  `--- a/${FREE_PAGE}`,
  `+++ b/${FREE_PAGE}`,
  '@@ -1,1 +1,2 @@',
  ' # Retro',
  `+${MOVED_RULE}`,
]

// The same addition, plus the guideline page being DELETED in the same draft. This is the corpus's
// own remedy for a cross-layer duplicate carried out in one diff: "Two layers stating contradicting
// rules are fixed by moving the rule into one layer" (`docs/knowledge-layers.md`, `UC-KNOW-2`).
const MOVE_BY_DELETION_PATCH = [
  `diff --git a/${GUIDELINE_PAGE} b/${GUIDELINE_PAGE}`,
  'deleted file mode 100644',
  'index 1111111..0000000',
  `--- a/${GUIDELINE_PAGE}`,
  '+++ /dev/null',
  '@@ -1,1 +0,0 @@',
  `-${MOVED_RULE}`,
  ...ADD_RULE_HUNK,
  '',
].join('\n')

// The same move, done by editing the guideline page instead of removing it. The two halves of the
// overlay are different code paths, so they get a case each: a removed page leaves the corpus, a
// modified one stays in it with the drafted content.
const MOVE_BY_EDIT_PATCH = [
  `diff --git a/${GUIDELINE_PAGE} b/${GUIDELINE_PAGE}`,
  'index 1111111..6666666 100644',
  `--- a/${GUIDELINE_PAGE}`,
  `+++ b/${GUIDELINE_PAGE}`,
  '@@ -1,2 +1,1 @@',
  ' # Node',
  `-${MOVED_RULE}`,
  ...ADD_RULE_HUNK,
  '',
].join('\n')

const ADD_RULE_PATCH = [...ADD_RULE_HUNK, ''].join('\n')

function freeMaterial(patch = FREE_PATCH, content = FREE_CONTENT): WorkspaceMaterial {
  return { wiki: WIKI, base: BASE, patch, pages: [{ path: FREE_PAGE, content }] }
}

function removalMaterial(): WorkspaceMaterial {
  return { wiki: WIKI, base: BASE, patch: REMOVAL_PATCH, pages: [] }
}

// The workspace the chain works in. `material()` reads through a supplier, so a feedback round can
// change what the same workspace hands over, which is what plan 5.1 means by feedback continuing in
// the same workspace.
class FakeWorkspace implements WriteWorkspace {
  disposals = 0
  materialCalls = 0
  refreshCalls = 0
  // A teardown that fails, which a real one does the moment a file under the clone is held open.
  // It is here because the ORDER inside `dispose` is a property under test: the chain record is
  // ended after the tree, so a teardown that throws leaves the record that says the chain existed.
  disposeFails?: Error
  // The commit the wiki has moved to, when a case moves it. Absent leaves the wiki standing where
  // this workspace does, which is what every case that is not about a refresh needs.
  fetched?: string
  // What `refresh` throws instead of answering: an unreachable wiki, or the conflict the real one
  // reports when part of the draft does not re-apply
  // (`git-workspace.errors.ts`'s `WorkspaceConflictError`).
  refreshFails?: Error
  // Where the clone stands. `refresh` moves it onto what it fetched, and `material` then reports
  // that commit as the base, which is the one behaviour of the real workspace the refresh cases turn
  // on: the base travels with the patch, so a moved clone hands over a draft with a new base and
  // therefore a new id (`git-workspace.ts`'s `refresh` and `material`).
  private standsOn: string

  constructor(
    readonly chain: string,
    readonly wiki: string,
    readonly base: string,
    // The directory the agent may change things in. It is a field of the workspace and never
    // derived from a root plus the chain id, because the derivation would be a second answer to
    // where a chain's clone is (`write-shapes.ts`'s `WriteWorkspace.root`), and this fake has to be
    // as unhelpful about that as the real implementation: it is handed a root and repeats it back.
    readonly root: string,
    private readonly supply: () => WorkspaceMaterial,
  ) {
    this.standsOn = base
  }

  async material(): Promise<WorkspaceMaterial> {
    this.materialCalls += 1
    const material = this.supply()
    // Untouched while nothing has moved the clone, so every case that is not about a refresh sees
    // exactly the material its supplier hands over.
    return this.standsOn === this.base ? material : { ...material, base: this.standsOn }
  }

  async refresh(): Promise<{ head: string }> {
    this.refreshCalls += 1
    // The clone moves onto what it fetched even when the re-apply conflicts: the real one reports
    // the conflict FROM the new commit, with the disagreement left in the tree for the agent to
    // settle there (`git-workspace.errors.ts`'s `WorkspaceConflictError`).
    this.standsOn = this.fetched ?? this.standsOn
    if (this.refreshFails) {
      throw this.refreshFails
    }
    return { head: this.standsOn }
  }

  async dispose(): Promise<void> {
    if (this.disposeFails) {
      throw this.disposeFails
    }
    this.disposals += 1
  }
}

class FakeWorkspacePort implements WriteWorkspacePort {
  readonly opened: FakeWorkspace[] = []
  material: WorkspaceMaterial = freeMaterial()
  failWith?: Error

  async open(wiki: string, chain: string): Promise<WriteWorkspace> {
    if (this.failWith) {
      throw this.failWith
    }
    // One directory per chain, the way `GitWriteWorkspacePort.open` lays them out. Two chains
    // sharing one directory would be two drafts taken from one tree.
    const workspace = new FakeWorkspace(
      chain,
      wiki,
      BASE,
      `${WORKSPACES_ROOT}/${chain}`,
      () => this.material,
    )
    this.opened.push(workspace)
    return workspace
  }
}

class FakeDocReview implements DocReviewPort {
  verdict: ReviewVerdict = { kind: 'approved' }
  // One answer per attempt, consumed in order and falling back to `verdict` once it runs out. The
  // two-attempt loop of `DOC_REVIEW_ROUND_CAP` is the thing under test in several cases below, and
  // a single verdict field cannot express "refused, then approved": with only that field, the case
  // that proves the loop stops at the first approval and the case that proves it stops at the cap
  // would be the same input. An entry that is an `Error` is THROWN rather than returned, which is
  // the other case a fixed verdict cannot state.
  readonly answers: (ReviewVerdict | Error)[] = []
  readonly reviewed: string[] = []
  readonly requests: DocReviewRequest[] = []

  async review(request: DocReviewRequest): Promise<ReviewVerdict> {
    this.requests.push(request)
    const { draft } = request
    this.reviewed.push(draft.id)
    const answer = this.answers.shift()
    if (answer instanceof Error) {
      throw answer
    }
    return answer ?? this.verdict
  }
}

class FakeWikiWriter implements WikiWriterPort {
  readonly requests: WikiWriteRequest[] = []
  outcome: WikiWriteOutcome = { kind: 'written', commit: 'c0ffee1', grantId: 'receipt-1' }

  async write(request: WikiWriteRequest): Promise<WikiWriteOutcome> {
    this.requests.push(request)
    return this.outcome
  }
}

class FakeWriteCorpus implements WriteCorpusPort {
  stored: CorpusPage[] = []
  // One entry per call, holding the whole list that call asked for, because WHICH wikis the gate
  // compares a draft against is now the property under test: a fake that flattened the lists could
  // not tell one read of two wikis from two reads of one.
  readonly asked: string[][] = []

  // Filters by the requested wikis exactly as the real reader does (`write-corpus.ts:pages`). A fake
  // that answered its whole list whatever it was asked for would let a gate that never asked for the
  // general wiki pass the cross-wiki case below.
  async pages(wikis: readonly string[]): Promise<CorpusPage[]> {
    this.asked.push([...wikis])
    return this.stored.filter((page) => wikis.includes(page.wiki))
  }

  // The chain never reads a single stored page: its drafted pages come out of the workspace, and the
  // corpus is only the duplicate check's other side. The method is answered out of the SAME list all
  // the same, because a fake whose two answers could disagree about one page is exactly the bug the
  // two readers were collapsed into one to prevent (`write-corpus.ts`).
  async page(wiki: string, path: string): Promise<CorpusPage | undefined> {
    return this.stored.find((page) => page.wiki === wiki && page.path === path)
  }
}

// Deterministic chain ids, so an assertion can name one. The production default is randomUUID.
function chainIds(): () => string {
  let issued = 0
  return () => {
    issued += 1
    return `chain-${issued}`
  }
}

interface Harness {
  service: WriteGateService
  drafts: InMemoryDraftStore
  workspaces: FakeWorkspacePort
  review: FakeDocReview
  writer: FakeWikiWriter
  corpus: FakeWriteCorpus
  audit: AuditStore
}

function harness(
  options: Partial<WriteGateOptions> = {},
  storeOpts: { cap?: number } = {},
): Harness {
  const drafts = new InMemoryDraftStore({
    ...storeOpts,
    now: () => CHAIN_OPENED_AT,
    newChainId: chainIds(),
  })
  const workspaces = new FakeWorkspacePort()
  const review = new FakeDocReview()
  const writer = new FakeWikiWriter()
  const corpus = new FakeWriteCorpus()
  const audit = new AuditStore()
  const service = new WriteGateService(drafts, workspaces, review, writer, corpus, audit, {
    grantSecret: SECRET,
    now: () => NOW,
    ...options,
  })
  return { service, drafts, workspaces, review, writer, corpus, audit }
}

// The draft a chain answers, for every case that is about what the draft IS rather than about the
// round budget. `draft` answers a `DraftOutcome` because the budget of `UC-KNOW-30` is spent by every
// draft after the first (`write-shapes.ts`), and a `capped` answer has no `Draft` fields on it: it is
// raised here, at the call, rather than read three assertions later as a pile of undefined.
async function draftedIn(service: WriteGateService, chain: string, actor = AGENT): Promise<Draft> {
  const outcome = await service.draft({ chain, actor })
  if (outcome.kind !== 'drafted') {
    throw new Error(`the chain answered "${outcome.kind}" where this case needs a draft`)
  }
  return outcome.draft
}

// The same, for a round of feedback: `FeedbackOutcome` is `revised` or `capped`, and a case about
// the revision has nothing to say about a chain that ended instead.
async function revisedIn(
  service: WriteGateService,
  chain: string,
  id: string,
  actor = AGENT,
): Promise<Draft> {
  const outcome = await service.feedback({ chain, id, actor })
  if (outcome.kind !== 'revised') {
    throw new Error(`the chain answered "${outcome.kind}" where this case needs a revision`)
  }
  return outcome.draft
}

// The same, for a round that carries the WORDS of the feedback. A separate helper rather than a
// fifth parameter on the one above, because the cases that pass text are about the text and the
// ones that do not must keep calling the route the way every other caller does today.
async function revisedInWith(
  service: WriteGateService,
  chain: string,
  id: string,
  text: string,
  actor = AGENT,
): Promise<Draft> {
  const outcome = await service.feedback({ chain, id, actor, text })
  if (outcome.kind !== 'revised') {
    throw new Error(`the chain answered "${outcome.kind}" where this case needs a revision`)
  }
  return outcome.draft
}

// The draft out of a refresh. `RefreshOutcome` is a union for the reason every outcome in this
// package is one, and a case about the refreshed draft has nothing to say about a chain that was
// already current, that conflicted or whose rounds had ended: it is raised here, at the call, rather
// than read three assertions later as a pile of undefined.
function refreshedDraft(outcome: RefreshOutcome): Draft {
  if (outcome.kind !== 'refreshed') {
    throw new Error(`the chain answered "${outcome.kind}" where this case needs a refreshed draft`)
  }
  return outcome.draft
}

describe('WriteGateService.openChain', () => {
  it('opens the chain, opens its workspace under the chain id and answers the base to work from', async () => {
    const { service, workspaces, drafts } = harness()

    const opened = await service.openChain({ wiki: WIKI, actor: AGENT })

    // The ROOT travels with the base, because the caller has to be told where to work: the draft
    // is a diff against `base` taken from the tree in `root` (plan 5.1), and a caller that knows
    // the base but not the directory has nothing to change. It is TAKEN from the workspace and
    // never derived from a configured root plus the chain id, for the reason the seam states at
    // `write-shapes.ts`'s `WriteWorkspace.root`: the derivation would be a second answer to where a
    // chain's clone is, and the two would disagree the first time the implementation nests or
    // renames a directory.
    expect(opened).toEqual({ chain: 'chain-1', root: `${WORKSPACES_ROOT}/chain-1`, base: BASE })
    expect(opened.root).toBe(workspaces.opened[0].root)
    expect(workspaces.opened).toHaveLength(1)
    expect(workspaces.opened[0].chain).toBe('chain-1')
    expect(workspaces.opened[0].wiki).toBe(WIKI)
    // The opener is recorded on the chain, which is what the two-party comparison at authorize
    // reads (`UC-KNOW-29`, :833-835).
    expect((await drafts.chain('chain-1'))?.openedBy).toBe(AGENT)
  })

  it('hands two chains two different roots, so neither drafts out of the other tree', async () => {
    // The fail-open case of this pair. One directory for two chains is one tree for two drafts: a
    // second chain's agent would change the tree the first chain's diff is taken from, so a
    // confirmation given on one chain's draft would ship the other chain's edits. That is the hole
    // the content hash cannot close, because the hash is over the diff that WAS taken (plan 5.1
    // point 2), and it is the reason the root comes from the workspace that owns it: two workspaces
    // are two directories, and this service never invents either name.
    const { service } = harness()

    const first = await service.openChain({ wiki: WIKI, actor: AGENT })
    const second = await service.openChain({ wiki: WIKI, actor: AGENT })

    expect(first.chain).not.toBe(second.chain)
    expect(first.root).not.toBe(second.root)
  })

  it('audits nothing for opening a chain, because opening one authorizes no write', async () => {
    // Exactly two calls append an audit row, and they are the two that decide about a write. A row
    // per chain would make the log answer "how many drafts were started" where it is read as "what
    // was authorized".
    const { service, audit } = harness()
    await service.openChain({ wiki: WIKI, actor: AGENT })
    expect(audit.list()).toEqual([])
  })

  it('lets a workspace that cannot be opened fail by name rather than answering a chain', async () => {
    // `UnavailableWorkspacePort` rejects with `WorkspaceUnavailable` in a deployment with no
    // workspace configured (`workspace.port.ts:31-38`). The chain has already been opened by then,
    // and it stays unusable rather than becoming a chain that drafts from nothing: `draft()` refuses
    // it below for having no workspace.
    const { service, workspaces } = harness()
    workspaces.failWith = new Error('no workspace root configured')
    await expect(service.openChain({ wiki: WIKI, actor: AGENT })).rejects.toThrow(
      'no workspace root configured',
    )
    await expect(service.draft({ chain: 'chain-1', actor: AGENT })).rejects.toThrow(
      WorkspaceGoneError,
    )
  })
})

describe('WriteGateService.draft', () => {
  it('assembles the draft from the workspace material, classifies it and stores it by (chain, id)', async () => {
    const { service, drafts, corpus } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })

    const draft = await draftedIn(service, chain)

    expect(draft.chain).toBe(chain)
    expect(draft.wiki).toBe(WIKI)
    expect(draft.base).toBe(BASE)
    expect(draft.patch).toBe(FREE_PATCH)
    expect(draft.class).toEqual({ kind: 'free' })
    expect(draft.checks).toEqual([])
    expect(draft.rounds).toBe(0)
    // One review attempt, spent HERE rather than at authorize, which is the decision of
    // 2026-09-10 (`write-shapes.ts`'s `Draft.reviewRounds`). The loop itself has its own describe
    // block below; this is the field on the ordinary draft.
    expect(draft.reviewRounds).toBe(1)
    expect(draft.review).toEqual({ kind: 'approved' })
    expect(draft.capped).toBe(false)
    expect(draft.createdAt).toBe(CREATED_AT)
    // The corpus is read once per draft, for the wikis this draft is comparable against. `WIKI` is
    // the general wiki here, so `comparableWikis` collapses the pair to one name and there is
    // nothing else to read (`write-corpus.ts:comparableWikis`).
    expect(corpus.asked).toEqual([[WIKI]])
    expect(await drafts.get(chain, draft.id)).toEqual(draft)
  })

  it('forces a draft that removes a page, and names the page in the reason', async () => {
    // "Every removal is forced, because the ramifications report is owed to a person before the
    // removal and no gate afterwards replaces it" (:311-313).
    const { service, workspaces } = harness()
    workspaces.material = removalMaterial()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })

    const draft = await draftedIn(service, chain)

    expect(draft.class).toEqual({
      kind: 'forced',
      reasons: [{ kind: 'removal', path: REMOVED_PAGE, removes: 'page' }],
    })
  })

  it('carries the mechanical findings the corpus produces, so the duplicate check really runs', async () => {
    // The finding can only exist if the corpus port was read: `checkLiteralDuplicate` answers
    // nothing for a corpus it was not given (`checks/literal-duplicate.ts:103-135`). A service that
    // passed an empty list would report every draft clean, and the copied rule of `UC-KNOW-28`
    // would land unreported.
    const { service, corpus } = harness()
    corpus.stored = [
      { wiki: WIKI, path: 'guidelines/node.md', layer: 'L3', content: `# Node\n\n${FREE_LINE}\n` },
    ]
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })

    const draft = await draftedIn(service, chain)

    expect(draft.checks).toEqual([
      {
        check: 'literal-duplicate',
        page: FREE_PAGE,
        detail: expect.stringContaining('guidelines/node.md'),
      },
    ])
  })

  // WHY THE GATE SAYS NOTHING ABOUT THE REPOSITORY, in either direction. The repository half of the
  // code-path record was a gate finding for one afternoon, and the live run showed what that costs:
  // a page recording `global-config`, which is the repository the SOURCE names and this deployment
  // has no checkout of, was refused, and the repair round answered the refusal by rewriting the
  // record to `ai-workbench:src/**`. A true record became a false one because the harness pushed
  // for it. The knowledge base documents systems that do not live in this deployment's estate, so an
  // unresolvable name is often the truthful one, and the developer ruled on 2026-09-17 that it
  // warns rather than refuses.
  //
  // So the judgement moved out of the blocking list into `runReportOnlyChecks`, which the gate does
  // not run: a finding here costs a repair round, and that round is exactly the invention. The
  // event backstop runs it instead and reports it as a remark, which is pinned next door in
  // `wiki-event.service.spec.ts`. An invented PATH inside a repository the deployment does have is
  // a different matter and still blocks, which is what the cases above this one hold.

  it('leaves a repository no configured root answers to alone, however the estate is set', async () => {
    for (const codeRoots of [['/srv/repos/sampleapp-core'], ['/srv/repos/ai-workbench'], []]) {
      const { service } = harness({ codeRoots })
      const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })

      expect((await draftedIn(service, chain)).checks).toEqual([])
    }
  })

  it('reports no repository at all when this deployment configures no root', async () => {
    // A deployment with nothing in `CODE_SEARCH_ROOTS` knows no repository, which is not the same
    // as knowing that every recorded one is wrong. The check must stay quiet there rather than
    // refuse every page that carries a record.
    const { service } = harness({ codeRoots: [] })
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })

    expect((await draftedIn(service, chain)).checks).toEqual([])
  })

  // WHERE THE REMARK GOES INSTEAD, and the hole it closes is that it went nowhere. The judgement
  // moved out of the blocking list on 2026-09-17 and its only reader became the event backstop,
  // whose one trigger is the wiki webhook: `KB_WIKI_WEBHOOK_SECRET` is unset in this deployment, so
  // every delivery is refused at the door (`kb-api/kb-events.controller.ts`) and nobody ever read a
  // remark. The authorize row is where a person meets this draft anyway.
  it('puts the repository remark into the audit row of the authorize', async () => {
    const { service, audit } = harness({ codeRoots: ['/srv/repos/sampleapp-core'] })
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const draft = await draftedIn(service, chain)

    const outcome = await service.authorize({ chain, id: draft.id, actor: PERSON })

    // IT CHANGES NOTHING. The draft carries no check and the write is authorized, which is the
    // property that separates a remark from the refusal the ruling removed.
    expect(draft.checks).toEqual([])
    expect(outcome.kind).toBe('authorized')

    const [row] = audit.list({ action: 'kb.write.authorize' })
    expect(row.outcome).toBe('ok')
    expect(row.detail).toEqual({
      decision: 'allowed',
      // The name, not a count: the fix, when there is one, is almost always a repository this
      // deployment holds spelled another way, and a row saying "one remark" sends nobody anywhere.
      remarks: [expect.stringContaining('"ai-workbench"')],
    })
  })

  it('records no remark when a configured root answers to the recorded repository', async () => {
    // The other direction, so the case above cannot pass for a gate that writes a remarks field
    // into every row it appends.
    const { service, audit } = harness({ codeRoots: ['/srv/repos/ai-workbench'] })
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const draft = await draftedIn(service, chain)

    await service.authorize({ chain, id: draft.id, actor: PERSON })

    expect(audit.list({ action: 'kb.write.authorize' })[0].detail).toEqual({ decision: 'allowed' })
  })

  // The excuse reaches this reader too, from the same configuration the backstop is handed
  // (`kb-write.module.ts`): an operator who has accepted a name as genuinely foreign has accepted it
  // for both reports, and hearing about it in one of them is the permanently non-empty list one
  // report over.
  it('records no remark for a repository the deployment has accepted as foreign', async () => {
    const { service, audit } = harness({
      codeRoots: ['/srv/repos/sampleapp-core'],
      excusedRepositories: ['ai-workbench'],
    })
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const draft = await draftedIn(service, chain)

    await service.authorize({ chain, id: draft.id, actor: PERSON })

    expect(audit.list({ action: 'kb.write.authorize' })[0].detail).toEqual({ decision: 'allowed' })
  })

  // A refused authorize still carries the remark, and the two facts stay separate fields: the
  // refusal says why this write did not happen, the remark says what a person should look at in the
  // draft either way. Folding one into the other would make a remark read as a reason.
  it('carries the remark alongside a refusal rather than instead of it', async () => {
    const { service, review, audit } = harness({ codeRoots: ['/srv/repos/sampleapp-core'] })
    review.verdict = { kind: 'refused', detail: 'the page states a rule and sits in L5' }
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const draft = await draftedIn(service, chain)

    await service.authorize({ chain, id: draft.id, actor: AGENT })

    const [row] = audit.list({ action: 'kb.write.authorize' })
    expect(row.outcome).toBe('denied')
    expect(row.detail).toEqual({
      decision: 'refused',
      refusal: expect.any(String),
      remarks: [expect.stringContaining('"ai-workbench"')],
    })
  })

  // The hole these three cases close, and it made the gate refuse the one operation the layer
  // architecture prescribes: the checks ran against the store AS IT STANDS BEFORE THE WRITE, so a
  // draft that MOVED a rule from one layer to another inside one wiki was reported as a literal
  // duplicate of the very page it was emptying. "Two layers stating contradicting rules are fixed by
  // moving the rule into one layer" (`docs/knowledge-layers.md`, `UC-KNOW-2`), and the move is one
  // diff, so there was no way to satisfy the check from inside the chain at all: emptying the old
  // page first is a second chain, and a chain is bound to one wiki and one confirmation.
  it('does not flag a rule the draft MOVES to another layer by deleting the old page', async () => {
    const { service, workspaces, corpus } = harness()
    corpus.stored = [GUIDELINE_WITH_RULE]
    workspaces.material = {
      wiki: WIKI,
      base: BASE,
      patch: MOVE_BY_DELETION_PATCH,
      // The deleted page carries no content: a removed page has nothing left to check
      // (`write-shapes.ts:58-59`).
      pages: [{ path: FREE_PAGE, content: RETRO_WITH_RULE }],
    }
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })

    const draft = await draftedIn(service, chain)

    expect(draft.checks).toEqual([])
  })

  it('does not flag a rule the draft MOVES to another layer by emptying the old page', async () => {
    // The other half of the overlay: the guideline page stays in the corpus, and what the duplicate
    // check compares against is the content the DRAFT leaves on it, which no longer holds the rule.
    const { service, workspaces, corpus } = harness()
    corpus.stored = [GUIDELINE_WITH_RULE]
    workspaces.material = {
      wiki: WIKI,
      base: BASE,
      patch: MOVE_BY_EDIT_PATCH,
      pages: [
        { path: GUIDELINE_PAGE, content: GUIDELINE_WITHOUT_RULE },
        { path: FREE_PAGE, content: RETRO_WITH_RULE },
      ],
    }
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })

    const draft = await draftedIn(service, chain)

    expect(draft.checks).toEqual([])
  })

  it('still flags the same rule when the draft leaves the old page holding it', async () => {
    // The control, and without it the two cases above would pass just as well against a service that
    // had stopped reading the corpus: this is the same rule arriving on the same L5 page, with the
    // L3 page untouched, and it is a real duplicate that `UC-KNOW-28` owes the agent a finding for.
    const { service, workspaces, corpus } = harness()
    corpus.stored = [GUIDELINE_WITH_RULE]
    workspaces.material = {
      wiki: WIKI,
      base: BASE,
      patch: ADD_RULE_PATCH,
      pages: [{ path: FREE_PAGE, content: RETRO_WITH_RULE }],
    }
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })

    const draft = await draftedIn(service, chain)

    expect(draft.checks).toEqual([
      {
        check: 'literal-duplicate',
        page: FREE_PAGE,
        detail: expect.stringContaining(GUIDELINE_PAGE),
      },
    ])
  })

  // THE HOLE THESE FOUR CASES CLOSE, and it made the duplicate check blind to the duplicate the
  // layer architecture worries about most: the corpus was read for the ONE wiki the chain is bound
  // to, and `docs/knowledge-layers.md` deliberately puts the two halves of that duplicate in
  // DIFFERENT wikis. The general rules and the global memory page are in the general wiki, a
  // project's own L2, L3 and L5 pages are in that project's wiki, and "a project page that merely
  // restates a general rule is a defect, not emphasis" there, which `UC-KNOW-2` states for every
  // layer. So the case the architecture calls out first was the one case no corpus read could see
  // either side of.
  it('hands the reviewer the lower-layer pages of the corpus it read, and not the changed page', async () => {
    const { service, workspaces, corpus, review } = harness()
    const L5_PAGE: CorpusPage = { wiki: PROJECT_WIKI, path: 'notes.md', layer: 'L5', content: 'x' }
    corpus.stored = [GENERAL_GUIDELINE_WITH_RULE, L5_PAGE]
    workspaces.material = {
      wiki: PROJECT_WIKI,
      base: BASE,
      patch: FREE_PATCH,
      pages: [{ path: FREE_PAGE, content: FREE_CONTENT }],
    }
    const { chain } = await service.openChain({ wiki: PROJECT_WIKI, actor: AGENT })

    await draftedIn(service, chain)

    expect(review.requests[0].lowerLayers).toEqual([GENERAL_GUIDELINE_WITH_RULE])
  })

  it('flags a drafted project page against a page of the GENERAL wiki in another layer', async () => {
    const { service, workspaces, corpus } = harness()
    // Only the general wiki's page is in the store. The project has no copy of it, which is what
    // makes this the cross-wiki case rather than the same-wiki one above.
    corpus.stored = [GENERAL_GUIDELINE_WITH_RULE]
    workspaces.material = {
      wiki: PROJECT_WIKI,
      base: BASE,
      patch: ADD_RULE_PATCH,
      pages: [{ path: FREE_PAGE, content: RETRO_WITH_RULE }],
    }
    const { chain } = await service.openChain({ wiki: PROJECT_WIKI, actor: AGENT })

    const draft = await draftedIn(service, chain)

    // Both wikis are read, and in one call: the draft's own first, the general one second.
    expect(corpus.asked).toEqual([[PROJECT_WIKI, GENERAL_WIKI]])
    // The detail names the OTHER page, which is what the agent needs to decide which copy is
    // canonical (`UC-KNOW-28`), and the other page is in another wiki, so the wiki has to be in
    // there too: `guidelines/node.md` alone names a page both wikis have.
    expect(draft.checks).toEqual([
      {
        check: 'literal-duplicate',
        page: FREE_PAGE,
        detail:
          `line "${MOVED_RULE}" also appears in L3 page "${GUIDELINE_PAGE}" of wiki ` +
          `"${GENERAL_WIKI}"`,
      },
    ])
  })

  it('does not let a project draft delete a same-named page out of the general wiki corpus', async () => {
    // The overlay removes a page the diff REMOVES, and it has to do that PER WIKI. A diff belongs to
    // one wiki, `guidelines/node.md` is a page name every wiki has, and a project that deletes its
    // own copy of a rule has not touched the general one. An overlay that matched the removal by
    // path alone would drop the general page out of the corpus, and the rule the project just copied
    // into another layer would land unreported: the fail-open direction, reached by a diff any agent
    // can write.
    const { service, workspaces, corpus } = harness()
    corpus.stored = [GENERAL_GUIDELINE_WITH_RULE]
    workspaces.material = {
      wiki: PROJECT_WIKI,
      base: BASE,
      // Deletes `guidelines/node.md` in the PROJECT wiki and adds the rule to the project's L5 page.
      patch: MOVE_BY_DELETION_PATCH,
      pages: [{ path: FREE_PAGE, content: RETRO_WITH_RULE }],
    }
    const { chain } = await service.openChain({ wiki: PROJECT_WIKI, actor: AGENT })

    const draft = await draftedIn(service, chain)

    expect(draft.checks).toEqual([
      {
        check: 'literal-duplicate',
        page: FREE_PAGE,
        detail: expect.stringContaining(`of wiki "${GENERAL_WIKI}"`),
      },
    ])
  })

  it('reads one wiki when the chain is bound to the general wiki itself', async () => {
    // `comparableWikis` collapses the pair when the two are equal, so a general-wiki chain does not
    // ask for its own wiki twice. That is not a micro-optimisation: the duplicate check emits one
    // finding per other page on purpose (`checks/literal-duplicate.ts`), so the same page listed
    // twice would hand the agent the same canonical-copy question twice.
    const { service, corpus } = harness()
    corpus.stored = [GUIDELINE_WITH_RULE]
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })

    await draftedIn(service, chain)

    expect(corpus.asked).toEqual([[WIKI]])
  })

  // THE RESIDUE THIS PACKAGE DOES NOT CLOSE, asserted so that nobody reads the four cases above as
  // covering it. `checkLiteralDuplicate` only flags a line found in a DIFFERENT layer, because the
  // corpus says "one token in two layers is one finding"
  // (know-knowledge-and-context-architecture.md:808-809), and a repetition inside one layer is a
  // wording matter with no canonical-copy question behind it. So a general L3 guideline and a
  // project L3 guideline carrying the same rule are NOT flagged, even though the general page is now
  // in the corpus and read on every draft, and that pair is exactly what
  // `docs/knowledge-layers.md` calls a defect ("a project page that merely restates a general rule
  // is a defect, not emphasis") and what it says of two project wikis: "The same rule appearing in
  // two project wikis is the signal that it was never project specific." No check in this package
  // covers it; the weight sits on the forced human confirmation every L3 change carries
  // (`UC-KNOW-12`), which this draft does get.
  it('does not flag a project L3 page restating a general L3 rule, which stays uncovered', async () => {
    const { service, workspaces, corpus } = harness()
    corpus.stored = [GENERAL_GUIDELINE_WITH_RULE]
    workspaces.material = {
      wiki: PROJECT_WIKI,
      base: BASE,
      patch: RESTATE_PATCH,
      pages: [{ path: GUIDELINE_PAGE, content: GUIDELINE_RESTATING_RULE }],
    }
    const { chain } = await service.openChain({ wiki: PROJECT_WIKI, actor: AGENT })

    const draft = await draftedIn(service, chain)

    // The general page WAS read, so this is the check declining to speak and not a corpus that
    // missed it. Without this assertion the case would pass just as well against the bug the cases
    // above close.
    expect(corpus.asked).toEqual([[PROJECT_WIKI, GENERAL_WIKI]])
    expect(draft.checks).toEqual([])
    // What does hold: the change is forced to a human confirmation, because every L3 change is
    // (`UC-KNOW-12`). That is the whole of the weight on this case.
    expect(draft.class).toEqual({
      kind: 'forced',
      reasons: [{ kind: 'rule-layer', path: GUIDELINE_PAGE, layer: 'L3' }],
    })
  })

  // The hole these two cases close, and it defeated `UC-KNOW-30` from the side nobody was watching:
  // the feedback cap counted only calls to `feedback`, so the same caller could revise a chain
  // without limit by calling `draft` again. The corpus gives the count to the HARNESS precisely so
  // that neither the agent nor the caller decides when to stop ("The harness holds the draft and
  // counts the rounds, so the cap belongs to the harness and not to the agent",
  // know-knowledge-and-context-architecture.md:857-858), and a counter a caller walks around by
  // choosing another route is the caller's.
  //
  // ONE counter, spent by every draft after the first, which is also what keeps it from being spent
  // twice: `feedback` no longer counts anything itself, it delegates here (see the service).
  it('spends a round on every draft after the first, so the cap ends the drafts too', async () => {
    const { service, workspaces, drafts } = harness({}, { cap: 2 })
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })

    const kinds: string[] = []
    // A different patch per call, or the round would put the same content hash back and the chain
    // would hold one draft rather than the three it counts (`write-shapes.ts`'s `Draft`). The last
    // two repeat on purpose: the fourth call assembles that material and then reaches the cap, so
    // the draft it would have produced is never stored and the repeat cannot add an entry. The
    // assembly happens before the cap check since the round moved behind the material (see the
    // cases on an unassemblable tree below), which is why this material has to be a real draft.
    for (const patch of [FREE_PATCH, REVISED_PATCH, ADD_RULE_PATCH, ADD_RULE_PATCH]) {
      workspaces.material = freeMaterial(patch)
      kinds.push((await service.draft({ chain, actor: AGENT })).kind)
    }

    // The first is free, then two rounds, then the exit. Three drafts out of four calls.
    expect(kinds).toEqual(['drafted', 'drafted', 'drafted', 'capped'])
    expect((await drafts.chain(chain))?.rounds).toBe(2)
    expect(await drafts.drafts(chain)).toHaveLength(3)
  })

  // A REDRAFT AFTER A MECHANICAL FINDING IS FREE, and the rule is the store's own state rather
  // than a claim the caller makes. A draft the checks found something on is refused by the gate one
  // step before the review, so it is not a draft anybody could act on and nobody was ever shown it;
  // charging the chain's feedback budget for the harness's own retry would spend the user's rounds
  // on a page the user never saw. It cannot be gamed either: the only way to reach the free path is
  // to produce a draft that is worth nothing.
  it('does not spend a round on a redraft of a draft the mechanical checks flagged', async () => {
    const { service, workspaces, corpus, drafts } = harness({}, { cap: 2 })
    // The corpus that makes the duplicate check fire on the first draft, exactly as the case above
    // arranges it.
    corpus.stored = [
      {
        wiki: WIKI,
        path: 'guidelines/node.md',
        layer: 'L3',
        content: `# Node

${FREE_LINE}
`,
      },
    ]
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })

    const flagged = await draftedIn(service, chain)
    expect(flagged.checks).not.toEqual([])

    // The repair: the finding is gone because the corpus no longer holds the duplicate, and the
    // material differs so the store really holds a second draft.
    corpus.stored = []
    workspaces.material = freeMaterial(REVISED_PATCH)
    const repaired = await draftedIn(service, chain)

    expect(repaired.checks).toEqual([])
    expect(repaired.id).not.toBe(flagged.id)
    // The whole point: two drafts, no round spent, so the user still has every round of
    // `UC-KNOW-30` to give feedback with.
    expect((await drafts.chain(chain))?.rounds).toBe(0)
    expect(await drafts.drafts(chain)).toHaveLength(2)
  })

  // The same exemption for the other thing that stops a draft being written. A refused verdict is
  // refused at authorize, so the agent authors again against what the reviewer said, and that round
  // is the harness answering itself rather than the person spending one of theirs.
  it('does not spend a round on a redraft of a draft the reviewer refused', async () => {
    const { service, workspaces, review, drafts } = harness({}, { cap: 2 })
    review.verdict = { kind: 'refused', detail: 'the page states a rule and sits in L5' }
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })

    const first = await draftedIn(service, chain)
    expect(first.review).toEqual({ kind: 'refused', detail: expect.any(String) })

    review.verdict = { kind: 'approved' }
    workspaces.material = freeMaterial(REVISED_PATCH)
    const second = await draftedIn(service, chain)

    expect(second.review).toEqual({ kind: 'approved' })
    expect((await drafts.chain(chain))?.rounds).toBe(0)
  })

  // And the person's own round is spent whatever the verdict was. `feedback` is the route that says
  // somebody spoke, and the exemption above must not reach it: a caller giving feedback on a refused
  // draft would otherwise revise for free forever.
  it('spends the round of a person giving feedback on a refused draft', async () => {
    const { service, workspaces, review, drafts } = harness({}, { cap: 2 })
    review.verdict = { kind: 'refused', detail: 'the page states a rule and sits in L5' }
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const first = await draftedIn(service, chain)

    workspaces.material = freeMaterial(REVISED_PATCH)
    await revisedIn(service, chain, first.id)

    expect((await drafts.chain(chain))?.rounds).toBe(1)
  })

  it('still spends a round on a redraft of a CLEAN draft, which is the ordinary case', async () => {
    const { service, workspaces, drafts } = harness({}, { cap: 2 })
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })

    const first = await draftedIn(service, chain)
    expect(first.checks).toEqual([])
    workspaces.material = freeMaterial(REVISED_PATCH)
    await draftedIn(service, chain)

    expect((await drafts.chain(chain))?.rounds).toBe(1)
  })

  it('shares the one budget with feedback, in any interleaving, and produces nothing at the cap', async () => {
    const { service, workspaces, drafts } = harness({}, { cap: 2 })
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })

    const first = await draftedIn(service, chain)
    workspaces.material = freeMaterial(REVISED_PATCH)
    const revised = await service.feedback({ chain, id: first.id, actor: AGENT })
    expect(revised.kind).toBe('revised')
    workspaces.material = freeMaterial(ADD_RULE_PATCH)
    const third = await draftedIn(service, chain)

    // Two rounds spent over two different routes, which is the whole of the finding: the budget is
    // the chain's and not the route's.
    expect((await drafts.chain(chain))?.rounds).toBe(2)
    const history = (await drafts.drafts(chain)).map((draft) => draft.id)

    const byDraft = await service.draft({ chain, actor: AGENT })
    const byFeedback = await service.feedback({ chain, id: third.id, actor: AGENT })

    // Both routes reach the SAME exit, and it hands back the draft that waits for the user
    // (`UC-KNOW-30`: "the draft goes to the user / And the draft carries the flag").
    expect(byDraft).toEqual({
      kind: 'capped',
      draft: expect.objectContaining({ capped: true }),
      cap: 2,
    })
    expect(byDraft.kind === 'capped' ? byDraft.draft.id : '').toBe(third.id)
    expect(byFeedback.kind).toBe('capped')

    // And neither produced a draft: a new one here would be a third round wearing the name of the
    // second.
    expect((await drafts.drafts(chain)).map((draft) => draft.id)).toEqual(history)
  })

  it('hands the capped exit the last draft PRODUCED, even when a round fell back to earlier content', async () => {
    // THE HOLE THIS CLOSES: a round that undoes itself produces the earlier content again, and the
    // id is the content hash, so that draft comes back under the id it already had. While the
    // store only replaced such a draft in place, `latest` still answered the one before it, and
    // `spendRound` flags `order[last]`, so the person waiting at the capped exit was handed a
    // draft that is not the one the chain is waiting on ("the flagged draft waits for the user",
    // `UC-KNOW-30`'s second scenario).
    const { service, workspaces, drafts } = harness({}, { cap: 2 })
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })

    const first = await draftedIn(service, chain)
    workspaces.material = freeMaterial(REVISED_PATCH)
    const second = await draftedIn(service, chain)
    // Back to the first draft's material, byte for byte, which is the fallback round.
    workspaces.material = freeMaterial(FREE_PATCH)
    const third = await draftedIn(service, chain)
    expect(third.id).toBe(first.id)
    expect(second.id).not.toBe(first.id)

    const capped = await service.draft({ chain, actor: AGENT })

    expect(capped.kind).toBe('capped')
    expect(capped.kind === 'capped' ? capped.draft.id : '').toBe(first.id)
    // The chain still holds two drafts and not three: the fallback moved an entry, it added none.
    expect((await drafts.drafts(chain)).map((draft) => draft.id)).toEqual([second.id, first.id])
    expect((await drafts.get(chain, first.id))?.capped).toBe(true)
  })

  it('spends no round for a workspace that holds no change, and leaves the chain usable', async () => {
    // THE HOLE THIS CLOSES, and it is the commonest mistake an authoring agent makes: it changed
    // nothing in the tree. While the round was spent before the material was read, that call took
    // a round and left no draft behind, so ten such calls ended the request of `UC-KNOW-30`
    // without a single draft having been produced by them.
    const { service, workspaces, drafts } = harness({}, { cap: 2 })
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const first = await draftedIn(service, chain)

    workspaces.material = freeMaterial('')
    await expect(service.draft({ chain, actor: AGENT })).rejects.toThrow(EmptyDraftError)

    expect((await drafts.chain(chain))?.rounds).toBe(0)
    // And the chain is usable afterwards: the round that was not spent is still there to spend.
    workspaces.material = freeMaterial(REVISED_PATCH)
    const second = await revisedIn(service, chain, first.id)
    expect(second.id).not.toBe(first.id)
    expect((await drafts.chain(chain))?.rounds).toBe(1)
    expect(await drafts.drafts(chain)).toHaveLength(2)
  })

  it('answers a flagged chain with its flagged draft, whatever the workspace now holds', async () => {
    // THE COST OF THE ORDER ABOVE, paid back here. Reading the material before the round is what
    // keeps a broken tree from spending one, but a chain that is ALREADY flagged has no round left
    // to protect, and running the assembly for it would make the draft that waits for the user
    // depend on the tree the agent happens to have left behind. An agent that reverted its own
    // edits after the cap would turn `UC-KNOW-30`'s "the flagged draft waits for the user" into a
    // refusal of the material, and the user would never see the draft they were sent to.
    //
    // So the flag is read off the chain record and answered first, before the workspace is touched
    // at all. `spendRound` is what answers it, because the cap belongs to the store: on a chain
    // whose rounds are already spent it takes nothing, it re-flags the same draft and reports the
    // configured cap, so this costs no second answer to the cap question.
    const { service, workspaces, drafts } = harness({}, { cap: 1 })
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const first = await draftedIn(service, chain)
    workspaces.material = freeMaterial(REVISED_PATCH)
    const second = await draftedIn(service, chain)
    const capped = await service.draft({ chain, actor: AGENT })
    expect(capped.kind).toBe('capped')

    // And now the tree goes back to holding no change at all, which before this fix raised
    // `EmptyDraftError` out of a chain that has nothing left to decide.
    workspaces.material = freeMaterial('')
    const again = await service.draft({ chain, actor: AGENT })

    expect(again.kind).toBe('capped')
    expect(again.kind === 'capped' ? again.draft.id : '').toBe(second.id)
    expect(again.kind === 'capped' ? again.cap : 0).toBe(1)
    expect((await drafts.chain(chain))?.rounds).toBe(1)
    expect(first.id).not.toBe(second.id)
  })

  it.each([
    ['a patch nothing can parse', { patch: 'this is not a patch at all\n' }, MalformedPatchError],
    ['a diff whose page the material does not carry', { pages: [] }, DraftMaterialError],
  ])('spends no round for %s either', async (_name, broken, expected) => {
    // The same ordering seen through the other two ways an assembly ends without a draft. All
    // three are refusals of material rather than of the caller's budget, so the round has to
    // survive them, and the three are mapped together on the route (`kb-api/kb-write.controller.ts`).
    const { service, workspaces, drafts } = harness({}, { cap: 2 })
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    await draftedIn(service, chain)

    workspaces.material = { ...freeMaterial(), ...broken }
    await expect(service.draft({ chain, actor: AGENT })).rejects.toThrow(expected)

    expect((await drafts.chain(chain))?.rounds).toBe(0)
  })

  it('refuses to draft in a chain nobody opened rather than opening one', async () => {
    // A silently created chain would come with a fresh feedback budget, which is the cap of
    // `UC-KNOW-30` defeated by a typo.
    const { service, drafts } = harness()
    await expect(service.draft({ chain: 'chain-invented', actor: AGENT })).rejects.toThrow(
      UnknownChainError,
    )
    expect(await drafts.chain('chain-invented')).toBeUndefined()
  })

  it('refuses to draft in a chain another party opened, and admits the party that opened it', async () => {
    // The hole this closes: a chain used to be addressed by its ID ALONE, so any authenticated
    // caller holding one could take a draft out of somebody else's workspace. That is not a path to
    // an unconfirmed write, it is a caller acting inside another party's work, and the tree it
    // drafts from is the one that party's next diff is taken against.
    //
    // The stranger here is the DECIDING PERSON of `UC-KNOW-29`, which is the sharper version of the
    // case: that person may confirm this chain's forced draft (`authorize` stays open to them,
    // :831-835) and still may not draft in it. Confirming and drafting are two different acts, and
    // only the second one belongs to the party that opened the chain.
    const { service } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })

    await expect(service.draft({ chain, actor: PERSON })).rejects.toThrow(ForeignChainError)
    // Three spellings of the opener's own name, all admitted, because the comparison is the same
    // normalization the two-party rule uses: two spellings of one account name are one party.
    for (const actor of [AGENT, 'Documentation-Agent', `  ${AGENT}  `]) {
      await expect(service.draft({ chain, actor })).resolves.toMatchObject({
        kind: 'drafted',
        draft: { chain },
      })
    }
  })
})

// ---------------------------------------------------------------------------------------------
// The doc review, which runs when the draft is PRODUCED
// ---------------------------------------------------------------------------------------------

// Settled with the developer on 2026-09-10, and it reverses what the plan said. The review runs at
// the END of `draft`, not at `authorize`, so the caller is shown a draft that has already been
// read. Two faults of the old order go away with it: nobody read a draft before a person looked at
// it, and the two-attempts-per-draft loop of plan decision 4 could not run at all, because at
// authorize a second attempt would have been a second reading of a draft the caller had already
// been shown.
//
// `UC-KNOW-11`'s second scenario is literally this trigger: "Given a draft that the agent changed
// after feedback / When the agent returns the new draft / Then the doc-review agent runs again"
// (know-knowledge-and-context-architecture.md, `UC-KNOW-11`). The plan assigned that trigger to
// `WP-40.5` and left this package's own call at authorize, which is the gap these cases close.
//
// Every case asserts the PORT CALL COUNT as well as the verdict, and that is deliberate: the count
// is the half a later refactor breaks in silence. A loop that asked three times, one that asked
// once and reported two, and one that asked again at authorize all answer the same verdict.
describe('WriteGateService.draft, the doc review that runs on the draft', () => {
  it('reviews the assembled draft and stores the approval it got on the first attempt', async () => {
    const { service, review, drafts } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })

    const draft = await draftedIn(service, chain)

    expect(draft.review).toEqual({ kind: 'approved' })
    expect(draft.reviewRounds).toBe(1)
    // The draft the reviewer was shown is the draft that came back, by id: a reviewer reading
    // something else than what the caller receives would make the verdict a statement about
    // nothing.
    expect(review.reviewed).toEqual([draft.id])
    // Stored WITH the verdict, because that is what `authorize` reads back instead of asking a
    // second time. A draft stored without it is refused there by the fail-closed branch of
    // `decideWrite`, so this assertion is what keeps the happy path reachable at all.
    expect(await drafts.get(chain, draft.id)).toEqual(draft)
  })

  it('asks a second time after a refusal and keeps the approval of that second attempt', async () => {
    const { service, review } = harness()
    review.answers.push({ kind: 'refused', detail: 'the page states a rule and sits in L5' })
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })

    const draft = await draftedIn(service, chain)

    // Stopping at the first approval is the half of the cap that costs money: a loop running to
    // the cap regardless would spend a second model call on every draft it had already passed.
    expect(draft.review).toEqual({ kind: 'approved' })
    expect(draft.reviewRounds).toBe(2)
    expect(review.reviewed).toEqual([draft.id, draft.id])
  })

  it('stops at the cap of two attempts and hands the refused draft back all the same', async () => {
    // The change itself, in one case. A refused review is neither an error nor a refusal of the
    // call: the caller receives the draft together with the verdict saying the review failed, and
    // decides what to do with it. That is the whole reason the review moved here.
    const { service, review, drafts } = harness()
    review.verdict = { kind: 'refused', detail: 'the page still states a rule and sits in L5' }
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })

    const outcome = await service.draft({ chain, actor: AGENT })

    // `drafted`, and deliberately not a third kind of outcome: `decideWrite` refuses this very
    // draft at authorize on the stored verdict, so nothing slips through, and a new kind would
    // change the contract `WP-40.5` builds against for no guarantee in return.
    expect(outcome.kind).toBe('drafted')
    if (outcome.kind !== 'drafted') return
    expect(outcome.draft.review).toEqual({
      kind: 'refused',
      detail: 'the page still states a rule and sits in L5',
    })
    // Written against the exported constant AND against the number, because the two are one
    // decision: the cap is two attempts per draft (`write-shapes.ts`), and a constant quietly
    // raised to three would otherwise make this case pass while three model calls were spent.
    expect(DOC_REVIEW_ROUND_CAP).toBe(2)
    expect(outcome.draft.reviewRounds).toBe(DOC_REVIEW_ROUND_CAP)
    expect(review.reviewed).toEqual([outcome.draft.id, outcome.draft.id])
    expect(await drafts.get(chain, outcome.draft.id)).toEqual(outcome.draft)
  })

  it('asks no reviewer at all when a mechanical check already found something', async () => {
    // "A check that code can run never goes to an agent"
    // (know-knowledge-and-context-architecture.md:810). The gate orders the checks ahead of the
    // review for that reason, and this is the same rule one step earlier: the draft cannot be
    // written whatever a reviewer says about it, so asking spends a model call to learn nothing.
    //
    // That draft is the ONE state in which the field may be absent (`write-shapes.ts`'s
    // `Draft.review`), so the absence is asserted as an absence rather than as `undefined`: a key
    // holding `undefined` reads as a verdict to anything asking whether the draft carries one.
    const { service, review, corpus } = harness()
    corpus.stored = [
      { wiki: WIKI, path: 'guidelines/node.md', layer: 'L3', content: `# Node\n\n${FREE_LINE}\n` },
    ]
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })

    const draft = await draftedIn(service, chain)

    expect(draft.checks).toHaveLength(1)
    expect(draft.reviewRounds).toBe(0)
    expect(Object.keys(draft)).not.toContain('review')
    expect(review.reviewed).toEqual([])
  })

  it('counts a reviewer that throws as an attempt and turns it into a refusal', async () => {
    // Same reasoning as `harness/gate/completion-gate.ts`, where a runner that throws becomes a
    // named failing gate rather than a rejection: the verdict channel is not an error channel. A
    // reviewer that is down must not lose the draft the agent just produced, so the throw becomes
    // the refusal it amounts to and `draft()` still answers a draft.
    const { service, review } = harness()
    review.answers.push(new Error('the review service answered 502'))
    review.answers.push(new Error('the review service answered 502 again'))
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })

    const draft = await draftedIn(service, chain)

    // `outage` is new in this expectation, and the old one is what it corrects: a thrown reviewer
    // produced a verdict shaped exactly like a judgement about the draft, which is what the
    // documentation agent then rendered to the author as the reviewer's reasons.
    expect(draft.review).toEqual({
      kind: 'refused',
      outage: true,
      detail: expect.stringContaining('the review service answered 502 again'),
    })
    expect(draft.reviewRounds).toBe(2)
    expect(review.reviewed).toHaveLength(2)
  })

  it('marks a reviewer that never read the draft as an outage, and a real refusal as a reading', async () => {
    // The two halves of the flag in one case, because it is the DIFFERENCE that carries it: a
    // refusal the model gave is a judgement about this draft and worth another round of authoring,
    // while a throw or a timeout is a fact about the deployment and is not. MEASURED on 2026-09-16:
    // a review killed by the answer lane's 90s timeout came back as a plain refusal and was fed to
    // the next authoring prompt as "the doc-review agent read your last draft and refused it".
    const { service, review } = harness()
    review.answers.push(new Error('claude CLI produced no result within 90000ms'))
    review.answers.push({ kind: 'refused', detail: 'the page states a rule and sits in L5' })
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })

    const draft = await draftedIn(service, chain)

    // The LAST attempt is the one that lands, and it was a reading, so no flag.
    expect(draft.review).toEqual({
      kind: 'refused',
      detail: 'the page states a rule and sits in L5',
    })
  })

  it('lets the second attempt follow a first one that threw', async () => {
    // A throw is one spent attempt and not the end of the loop, so a reviewer that fails once and
    // answers the second time approves the draft. The cap counts attempts, whatever each one did.
    const { service, review } = harness()
    review.answers.push(new Error('the review service answered 502'))
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })

    const draft = await draftedIn(service, chain)

    expect(draft.review).toEqual({ kind: 'approved' })
    expect(draft.reviewRounds).toBe(2)
    expect(review.reviewed).toHaveLength(2)
  })

  it('keeps a credential and an address out of the detail a thrown review becomes', async () => {
    // The message of an arbitrary throw can carry anything: an upstream body, a token in a URL, a
    // person's address echoed back by whatever the reviewer called. This detail is SHOWN TO THE
    // CALLER and travels into the log, so it goes through the audit path's own scrubber
    // (`core/audit/audit-detail.ts`), the same one every thrown message in `GovernanceService`
    // passes, rather than through a fresh guess at what is safe here.
    const hostile =
      'POST /review failed for malte@de.example.com with glpat-0123456789abcdefghij: ' +
      'x'.repeat(4000)
    const { service, review } = harness()
    review.answers.push(new Error(hostile), new Error(hostile))
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })

    const draft = await draftedIn(service, chain)
    const detail = draft.review?.kind === 'refused' ? draft.review.detail : ''

    expect(detail).not.toContain('malte@de.example.com')
    expect(detail).not.toContain('glpat-0123456789abcdefghij')
    expect(detail).toContain('[REDACTED')
    // Bounded, so a reviewer echoing a document body cannot put it on the draft and into the log.
    // The bound is the audit one (200 characters plus the truncation mark); the prefix this seam
    // adds is what the slack above it allows for.
    expect(detail.length).toBeLessThan(300)
  })

  it('does not ask the reviewer again at authorize, so the verdict cannot change underneath', async () => {
    // A second reading could contradict the verdict the caller was already shown, and a draft
    // whose verdict changes between being read and being authorized is one nobody can act on. It
    // is sound to store it because of the draft id: the id is the content hash, so the draft the
    // verdict is about can never change (`write-shapes.ts`'s `Draft.review`).
    const { service, review } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const draft = await draftedIn(service, chain)
    expect(review.reviewed).toEqual([draft.id])

    // The reviewer would refuse now. The authorize call must not notice.
    review.verdict = { kind: 'refused', detail: 'it changed its mind' }
    const outcome = await service.authorize({ chain, id: draft.id, actor: PERSON })

    expect(outcome.kind).toBe('authorized')
    expect(review.reviewed).toEqual([draft.id])
  })

  it('reviews every revised draft again, each with a counter of its own', async () => {
    // `UC-KNOW-11`'s second scenario: "Given a draft that the agent changed after feedback / When
    // the agent returns the new draft / Then the doc-review agent runs again". `feedback`
    // delegates to `draft`, so the review of a revision is not a second code path but the same
    // one, which is exactly what makes the counter belong to the draft and not to the chain.
    const { service, workspaces, review } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })

    // The FIRST draft spends both of its attempts. A counter that ran per chain would have
    // nothing left for the two rounds that follow, and this is the assertion that would fail.
    review.answers.push({ kind: 'refused', detail: 'the first draft states a rule and sits in L5' })
    const first = await draftedIn(service, chain)

    // A different patch per round, or the round would put the same content hash back and the chain
    // would hold one draft rather than three (`write-shapes.ts`).
    workspaces.material = freeMaterial(REVISED_PATCH)
    const second = await revisedIn(service, chain, first.id)
    workspaces.material = freeMaterial(ADD_RULE_PATCH, RETRO_WITH_RULE)
    const third = await revisedIn(service, chain, second.id)

    expect(new Set([first.id, second.id, third.id]).size).toBe(3)
    expect(review.reviewed).toEqual([first.id, first.id, second.id, third.id])
    expect([first.reviewRounds, second.reviewRounds, third.reviewRounds]).toEqual([2, 1, 1])
    expect([first.review, second.review, third.review]).toEqual([
      { kind: 'approved' },
      { kind: 'approved' },
      { kind: 'approved' },
    ])
  })

  it('reuses the stored verdict for material that has not changed, and asks the reviewer nothing', async () => {
    // THE HOLE THIS CLOSES, and it is the one that made the cap of two decorative. A draft id is
    // the content hash over `(wiki, base, patch)`, so a feedback round on byte-identical material
    // produces the SAME id. The store overwrites `byId` under that id, so every such round bought a
    // third, fourth and fifth reading of one content, and the newest verdict replaced the one the
    // caller had already been shown. Ten rounds of a default chain are up to 22 readings, and the
    // first approval among them wins.
    const { service, review, drafts } = harness()
    review.verdict = { kind: 'refused', detail: 'the page states a rule and sits in L5' }
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })

    const first = await draftedIn(service, chain)
    expect(first.reviewRounds).toBe(DOC_REVIEW_ROUND_CAP)
    expect(review.reviewed).toHaveLength(DOC_REVIEW_ROUND_CAP)

    // The reviewer would approve now, which is exactly the answer a caller looping on unchanged
    // material is fishing for.
    review.verdict = { kind: 'approved' }
    const second = await revisedIn(service, chain, first.id)

    expect(second.id).toBe(first.id)
    expect(second.review).toEqual({
      kind: 'refused',
      detail: 'the page states a rule and sits in L5',
    })
    expect(second.reviewRounds).toBe(DOC_REVIEW_ROUND_CAP)
    // Zero further attempts: the port was not called again at all.
    expect(review.reviewed).toHaveLength(DOC_REVIEW_ROUND_CAP)
    // And the stored draft still carries the verdict the caller was shown, which is the promise
    // the overwrite broke.
    expect((await drafts.get(chain, first.id))?.review).toEqual(second.review)
    // The feedback ROUND is spent all the same: that is the chain's budget and a different counter
    // from the per-draft review attempts.
    expect((await drafts.chain(chain))?.rounds).toBe(1)
  })

  it('reviews unchanged material whose stored draft was never read, because a check stopped it', async () => {
    // The other half of the reuse, and the reason it asks whether the stored draft carries a
    // VERDICT rather than whether a draft exists. A draft with `reviewRounds: 0` was skipped
    // because of a mechanical finding, and the corpus can have moved since, so the checks may now
    // be clean and the reviewer is owed the reading it never got.
    const { service, review, corpus, drafts } = harness()
    corpus.stored = [
      { wiki: WIKI, path: 'guidelines/node.md', layer: 'L3', content: `# Node\n\n${FREE_LINE}\n` },
    ]
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })

    const skipped = await draftedIn(service, chain)
    expect(skipped.reviewRounds).toBe(0)
    expect(Object.keys(skipped)).not.toContain('review')
    expect(review.reviewed).toEqual([])

    // The duplicate is gone from the corpus, so the same material is clean now.
    corpus.stored = []
    const read = await revisedIn(service, chain, skipped.id)

    expect(read.id).toBe(skipped.id)
    expect(read.checks).toEqual([])
    expect(read.review).toEqual({ kind: 'approved' })
    expect(read.reviewRounds).toBe(1)
    expect(review.reviewed).toEqual([read.id])
    expect((await drafts.get(chain, read.id))?.review).toEqual({ kind: 'approved' })
  })

  it('gives CHANGED material a fresh pair of attempts rather than the stored verdict', async () => {
    // The control case of the pair above: the reuse is keyed by the draft id, so different content
    // is a different draft and gets the two attempts of its own that plan decision 4 gives it.
    const { service, review, workspaces } = harness()
    review.verdict = { kind: 'refused', detail: 'the page states a rule and sits in L5' }
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })

    const first = await draftedIn(service, chain)
    workspaces.material = freeMaterial(REVISED_PATCH)
    const second = await revisedIn(service, chain, first.id)

    expect(second.id).not.toBe(first.id)
    expect(second.reviewRounds).toBe(DOC_REVIEW_ROUND_CAP)
    expect(review.reviewed).toEqual([first.id, first.id, second.id, second.id])
  })

  it('asks again on unchanged material whose stored verdict was an OUTAGE, and keeps a reading', async () => {
    // The reuse above protects a verdict somebody GAVE, so that a caller cannot keep asking until
    // it hears what it wants. An outage is the record of a reviewer that read nothing, so there is
    // no reading to replace and nothing to fish for; reused, it would freeze a minute of downtime
    // onto the draft for the life of the chain and the draft could never be authorized however
    // healthy the deployment became.
    const { service, review, drafts } = harness()
    review.answers.push(new Error('claude CLI produced no result within 90000ms'))
    review.answers.push(new Error('claude CLI produced no result within 90000ms'))
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })

    const down = await draftedIn(service, chain)
    expect(down.review).toEqual({
      kind: 'refused',
      outage: true,
      detail: expect.stringContaining('claude CLI produced no result'),
    })
    expect(review.reviewed).toHaveLength(DOC_REVIEW_ROUND_CAP)

    // The reviewer is back. The material has not changed, so this is the same draft id.
    const read = await revisedIn(service, chain, down.id)

    expect(read.id).toBe(down.id)
    expect(read.review).toEqual({ kind: 'approved' })
    expect(read.reviewRounds).toBe(1)
    expect(review.reviewed).toHaveLength(DOC_REVIEW_ROUND_CAP + 1)
    expect((await drafts.get(chain, read.id))?.review).toEqual({ kind: 'approved' })
  })
})

describe('WriteGateService.feedback', () => {
  it('spends a round and produces the next draft from the same workspace', async () => {
    // Plan 5.1: feedback continues in the SAME workspace and produces the next draft. One workspace
    // per chain is also what makes the round count mean anything: a second workspace would be a
    // second base and a draft nobody reviewed.
    const { service, workspaces, drafts } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const first = await draftedIn(service, chain)
    workspaces.material = freeMaterial(REVISED_PATCH)

    const outcome = await service.feedback({ chain, id: first.id, actor: AGENT })

    expect(outcome.kind).toBe('revised')
    const revised = outcome.kind === 'revised' ? outcome.draft : undefined
    expect(revised?.id).not.toBe(first.id)
    expect(revised?.rounds).toBe(1)
    expect(workspaces.opened).toHaveLength(1)
    expect((await drafts.drafts(chain)).map((draft) => draft.id)).toEqual([first.id, revised?.id])
  })

  it('ends the rounds at the cap, hands back the flagged draft and produces no new one', async () => {
    // "Given feedback rounds that reach the configured cap / When the caller sends more feedback /
    // Then the harness ends the rounds / And the draft goes to the user / And the draft carries the
    // flag that it reached the cap" (:857-874). Exactly `cap` rounds are spent, and the call after
    // them adds nothing to the chain: a new draft here would be an eleventh round wearing the name
    // of the tenth.
    const { service, workspaces, drafts } = harness({}, { cap: 1 })
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const first = await draftedIn(service, chain)
    workspaces.material = freeMaterial(REVISED_PATCH)
    const spent = await service.feedback({ chain, id: first.id, actor: AGENT })
    const revisedId = spent.kind === 'revised' ? spent.draft.id : ''

    const capped = await service.feedback({ chain, id: revisedId, actor: AGENT })

    expect(capped.kind).toBe('capped')
    expect(capped.kind === 'capped' ? capped.cap : 0).toBe(1)
    expect(capped.draft.id).toBe(revisedId)
    expect(capped.draft.capped).toBe(true)
    expect((await drafts.drafts(chain)).map((draft) => draft.id)).toEqual([first.id, revisedId])
  })

  it('refuses feedback on a draft nobody produced, and spends no round for it', async () => {
    // The round is the budget of `UC-KNOW-30`, so it may only be spent against a draft that exists.
    // Spending one for an unknown id would let a caller burn somebody else's budget by guessing.
    const { service, drafts } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    await draftedIn(service, chain)

    await expect(service.feedback({ chain, id: 'f'.repeat(64), actor: AGENT })).rejects.toThrow(
      UnknownDraftError,
    )
    expect((await drafts.chain(chain))?.rounds).toBe(0)
  })

  it('refuses feedback from a party that did not open the chain, and spends no round for it', async () => {
    // The hole this closes, and the round count is the whole of it: a chain addressed by its id
    // alone let any authenticated caller spend somebody else's feedback budget. The cap belongs to
    // the harness precisely so that a request ends in a decision ("The harness holds the draft and
    // counts the rounds, so the cap belongs to the harness and not to the agent", :857-859), so a
    // stranger who could spend rounds could drive another party's chain to `capped` and end its
    // revisions for it. The refusal therefore has to come BEFORE `spendRound`, which is what the
    // second assertion pins down: a refusal that cost a round would be the denial of service the
    // check exists to stop.
    const { service, drafts } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const first = await draftedIn(service, chain)

    await expect(service.feedback({ chain, id: first.id, actor: THIRD })).rejects.toThrow(
      ForeignChainError,
    )
    expect((await drafts.chain(chain))?.rounds).toBe(0)

    // The opener still gets its round, so the check refuses a stranger rather than the call.
    const outcome = await service.feedback({ chain, id: first.id, actor: AGENT })
    expect(outcome.kind).toBe('revised')
    expect((await drafts.chain(chain))?.rounds).toBe(1)
  })
})

describe('WriteGateService.authorize', () => {
  it('authorizes a free, reviewed draft and mints a grant that names this draft in this chain', async () => {
    const { service, review, audit } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const draft = await draftedIn(service, chain)

    const outcome = await service.authorize({ chain, id: draft.id, actor: PERSON })

    expect(outcome.kind).toBe('authorized')
    const grant = outcome.kind === 'authorized' ? outcome.grant : ''
    expect(outcome.kind === 'authorized' ? outcome.expiresAt : 0).toBe(NOW + WRITE_GRANT_TTL_MS)
    expect(verifyWriteGrant(grant, SECRET, NOW)).toEqual({
      chain,
      draftId: draft.id,
      purpose: 'wiki-write',
      exp: NOW + WRITE_GRANT_TTL_MS,
    })
    // The expiry is real: minutes, for the round trip to confirm, and not a window a person thinks
    // in (`write-shapes.ts`'s `WRITE_GRANT_TTL_MS`).
    expect(verifyWriteGrant(grant, SECRET, NOW + WRITE_GRANT_TTL_MS + 1)).toBeNull()
    expect(review.reviewed).toEqual([draft.id])
    expect(audit.list({ action: 'kb.write.authorize' })).toEqual([
      {
        id: expect.any(String),
        at: expect.any(String),
        actor: PERSON,
        action: 'kb.write.authorize',
        target: `${WIKI}/${draft.id}`,
        outcome: 'ok',
        axis: 'connector',
        detail: { decision: 'allowed' },
      },
    ])
  })

  it('refuses a forced draft that carries no confirmation, and mints nothing', async () => {
    const { service, workspaces, audit } = harness()
    workspaces.material = removalMaterial()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const draft = await draftedIn(service, chain)

    const outcome = await service.authorize({ chain, id: draft.id, actor: AGENT })

    // `toEqual` on the whole outcome is the assertion that nothing was minted: a grant field would
    // fail it. `UC-KNOW-9` grants the credential for one write (:238-243), so a refusal that handed
    // one out would be a refusal in name only.
    //
    // `offered` is the CAUSE, and this call is the first of the four the service can produce:
    // nothing was sent. All four used to render one sentence that said only that a confirmation
    // was needed, so a single-account operator had no way to tell which of the four they were in.
    expect(outcome).toEqual({
      kind: 'refused',
      refusal: {
        kind: 'needs-human-confirmation',
        reasons: [{ kind: 'removal', path: REMOVED_PAGE, removes: 'page' }],
        offered: 'none',
      },
    })
    expect(audit.list({ action: 'kb.write.authorize' })[0].outcome).toBe('denied')
  })

  it('authorizes a forced draft that a second party confirmed', async () => {
    const { service, workspaces } = harness()
    workspaces.material = removalMaterial()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const draft = await draftedIn(service, chain)

    const outcome = await service.authorize({
      chain,
      id: draft.id,
      actor: PERSON,
      confirmedBy: PERSON,
    })

    expect(outcome.kind).toBe('authorized')
  })

  it('refuses a forced draft the party that opened the chain confirmed for itself', async () => {
    // THE security test of this unit. The hole it closes: over the workbench interface "the caller
    // and the deciding person are two parties, which is the case the forced classes exist for"
    // (:833-835). If the caller's own name counted as a confirmation, every forced class of
    // `UC-KNOW-12` would be decorative, because the party that wrote the draft would grant its own
    // write and the ramifications report would be owed to nobody.
    //
    // Three spellings, all refused: the exact name, a case variant, and a padded one. A comparison
    // that let any of them through would be defeated by a caller sending its own name in another
    // shape.
    const { service, workspaces } = harness()
    workspaces.material = removalMaterial()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const draft = await draftedIn(service, chain)

    for (const confirmedBy of [AGENT, 'Documentation-Agent', `  ${AGENT}  `]) {
      const outcome = await service.authorize({ chain, id: draft.id, actor: AGENT, confirmedBy })
      // The cause travels, and it is the one that tells this refusal apart from a call that sent
      // nothing: a confirmation WAS given and it came from the party that opened the chain, so the
      // remedy is a second person and not a second attempt at filling the field in.
      expect(outcome).toEqual({
        kind: 'refused',
        refusal: {
          kind: 'needs-human-confirmation',
          reasons: [{ kind: 'removal', path: REMOVED_PAGE, removes: 'page' }],
          offered: 'the-opener',
        },
      })
    }
  })

  it('refuses a forced draft on which the opener named a third party as the confirmer', async () => {
    // The hole this closes, and it is the one that made every forced class of `UC-KNOW-12`
    // decorative: `confirmedBy` was free text, compared against the chain's opener and nothing
    // else. So the party that opened the chain could authorize its own forced draft by typing
    // somebody else's name into the field, and the person named never saw the draft.
    //
    // The corpus makes the confirmation an ACT rather than an attribute: "That person reads the
    // draft ... and the confirmation grants the write" (:831-835). A name that is not the party
    // making this call is therefore nobody's confirmation, whoever it belongs to.
    const { service, workspaces } = harness()
    workspaces.material = removalMaterial()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const draft = await draftedIn(service, chain)

    const outcome = await service.authorize({
      chain,
      id: draft.id,
      actor: AGENT,
      confirmedBy: PERSON,
    })

    // The whole outcome, so a minted grant would fail the case: a refusal that handed one out would
    // be a refusal in name only. The cause says which of the four this is: a name was sent and it
    // is not the party making the call, so the remedy is that the person named calls authorize
    // themselves rather than that somebody types a different name.
    expect(outcome).toEqual({
      kind: 'refused',
      refusal: {
        kind: 'needs-human-confirmation',
        reasons: [{ kind: 'removal', path: REMOVED_PAGE, removes: 'page' }],
        offered: 'not-the-caller',
      },
    })
  })

  it('authorizes a forced draft the deciding person confirmed by making the call themselves', async () => {
    // The other side of the same rule, and the shape `UC-KNOW-29` actually describes: the deciding
    // person reads the draft and confirms it, which over this seam means calling `authorize` under
    // their own name. Three spellings, all accepted, because the caller and the confirmer are
    // compared through the same normalization the two-party rule uses: two spellings of one account
    // name are one person, and treating them as two would refuse the confirmation that was given.
    const { service, workspaces } = harness()
    workspaces.material = removalMaterial()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const draft = await draftedIn(service, chain)

    for (const confirmedBy of [PERSON, 'Malte', `  ${PERSON}  `]) {
      const outcome = await service.authorize({ chain, id: draft.id, actor: PERSON, confirmedBy })
      expect(outcome.kind).toBe('authorized')
    }
  })

  it('refuses a forced draft on which a second party named a third party as the confirmer', async () => {
    // Nobody may confirm on somebody else's behalf, not even a party that is not the opener and
    // could have confirmed for itself. The distinction the previous two cases make is between
    // parties; this one is what stops it from collapsing into "anyone but the opener may fill the
    // field in", which would leave the same unread draft authorized under a borrowed name.
    const { service, workspaces } = harness()
    workspaces.material = removalMaterial()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const draft = await draftedIn(service, chain)

    const outcome = await service.authorize({
      chain,
      id: draft.id,
      actor: PERSON,
      confirmedBy: THIRD,
    })

    expect(outcome.kind).toBe('refused')
    expect(outcome.kind === 'refused' ? outcome.refusal.kind : '').toBe('needs-human-confirmation')
  })

  it('refuses a forced draft confirmed by an empty name', async () => {
    // An empty `confirmedBy` is no confirmation at all. It is worth its own case because the
    // comparison against the opener would answer "not the same party" for it, and a check written
    // as inequality alone would read a missing name as a second person.
    const { service, workspaces } = harness()
    workspaces.material = removalMaterial()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const draft = await draftedIn(service, chain)

    const outcome = await service.authorize({
      chain,
      id: draft.id,
      actor: PERSON,
      confirmedBy: '  ',
    })

    expect(outcome.kind).toBe('refused')
  })

  it('does not count the confirmation of a principal acting through an agent run', async () => {
    // The hole this closes: the forced confirmation of `UC-KNOW-29` was satisfied by any second
    // AUTHENTICATED principal, an agent run included. `Identity.via` is set when a principal acts
    // THROUGH an agent run (`core/governance/identity.ts`), and the route used to drop that fact on
    // the floor, so a session running under a person's identity could confirm the removal of an L3
    // page on that person's behalf. "That person reads the draft ... and the confirmation grants the
    // write" (know-knowledge-and-context-architecture.md:831-835): an agent run is not a person
    // reading a draft, whoever it runs as.
    //
    // Nothing sets `via` in this repository today, so the hole is latent rather than reachable, and
    // four other seams already guard it prospectively
    // (`harness/config-model/harness-config.controller.ts`, `terminal/terminal.service.ts`,
    // `terminal/terminal.gateway.ts`, `harness/debug-terminal/debug-terminal.service.ts`).
    //
    // The two halves of the case are one test on purpose: the same call, the same names, the same
    // draft, and the only difference is who the caller is acting as. Split in two, a service that
    // ignored the flag would still pass the second half.
    const { service, workspaces } = harness()
    workspaces.material = removalMaterial()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const draft = await draftedIn(service, chain)

    const throughAgent = await service.authorize({
      chain,
      id: draft.id,
      actor: PERSON,
      confirmedBy: PERSON,
      viaAgent: true,
    })

    // The cause is the run and not the names, which is also the order the service judges in: every
    // name in this call lines up, and a message that told the caller to check `confirmedBy` would
    // send them to the one thing that is already right.
    expect(throughAgent).toEqual({
      kind: 'refused',
      refusal: {
        kind: 'needs-human-confirmation',
        reasons: [{ kind: 'removal', path: REMOVED_PAGE, removes: 'page' }],
        offered: 'agent-run',
      },
    })

    // The same confirmation from the person themselves still authorizes the write, so the flag
    // refuses the agent run and not the confirmation.
    const inPerson = await service.authorize({
      chain,
      id: draft.id,
      actor: PERSON,
      confirmedBy: PERSON,
      viaAgent: false,
    })
    expect(inPerson.kind).toBe('authorized')
  })

  it('refuses a forced draft in a chain whose opener was never recorded', async () => {
    // Fail closed: with no opener on the chain there is nobody to be a second party TO, so no
    // confirmation can be shown to come from one. Answering "confirmed" here would turn a chain
    // opened without an actor into the way around the two-party rule.
    const { service, workspaces, drafts } = harness()
    workspaces.material = removalMaterial()
    // A chain with no opener cannot be DRAFTED in either, for the same fail-closed reason
    // (`requireOpener`: a blank name is nobody and matches nothing), so the draft is taken from a
    // chain that has an opener and put into the ownerless one through the store. What this case
    // judges is the confirmation, not how the draft got there, and the store's key is the pair
    // `(chain, id)`, so the same content hash lives in both chains as two different drafts.
    const owned = await service.openChain({ wiki: WIKI, actor: AGENT })
    const drafted = await draftedIn(service, owned.chain)
    const ownerless = await drafts.openChain(WIKI, '')
    await drafts.put({ ...drafted, chain: ownerless.chain })

    const outcome = await service.authorize({
      chain: ownerless.chain,
      id: drafted.id,
      actor: PERSON,
      confirmedBy: PERSON,
    })

    expect(outcome.kind).toBe('refused')
    expect(outcome.kind === 'refused' ? outcome.refusal.kind : '').toBe('needs-human-confirmation')
  })

  it('refuses an EARLIER draft of a capped chain, with the chain round count', async () => {
    // The hole this closes: the cap refusal read `draft.capped`, and the store flags only the LATEST
    // draft of a capped chain (`draft-store.ts`'s `spendRound`, where the flag goes on the draft that
    // waits for the user). So every earlier draft of the same chain stayed authorizable and
    // writable, while `renderRefusal` and the design record both say a capped chain writes nothing.
    // Nothing unreviewed lands that way, since the earlier draft still passes the checks, the review
    // and any forced confirmation, so this is a broken lifecycle invariant rather than an unsafe
    // write: "Then the harness writes no page from that draft / And the flagged draft waits for the
    // user" (know-knowledge-and-context-architecture.md:871-874) is a statement about the request,
    // and the request ended.
    //
    // The ROUNDS are half of the fix and they are asserted for their own sake: the message
    // interpolates the number ("this draft has spent N feedback rounds", `write-gate.ts`), and an
    // earlier draft's own count is the one it was created with, so a fix that carried the flag alone
    // would render "spent 0 feedback rounds and reached the configured feedback cap" to the person
    // who spent two.
    const { service, workspaces, review, drafts } = harness({}, { cap: 2 })
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const first = await draftedIn(service, chain)
    let last = first.id
    // A DIFFERENT patch per round, or the round would put the same content hash back and the chain
    // would hold one draft rather than the three the cap counts (`write-shapes.ts`'s `Draft`).
    for (const patch of [REVISED_PATCH, ADD_RULE_PATCH]) {
      workspaces.material = freeMaterial(patch)
      const spent = await service.feedback({ chain, id: last, actor: AGENT })
      last = spent.kind === 'revised' ? spent.draft.id : ''
    }
    // The call that ends the rounds. It flags the LATEST draft and nothing else, which is what makes
    // the first draft the case: its own record still says it is not capped.
    expect((await service.feedback({ chain, id: last, actor: AGENT })).kind).toBe('capped')
    expect((await drafts.get(chain, first.id))?.capped).toBe(false)
    expect((await drafts.get(chain, first.id))?.rounds).toBe(0)

    // Every review this chain has spent so far, snapshotted before the authorize call, so the
    // assertion below is about what THAT call costs rather than about the chain's whole history.
    const askedWhileDrafting = [...review.reviewed]

    const outcome = await service.authorize({ chain, id: first.id, actor: PERSON })

    // The whole outcome, so a minted grant fails the case.
    expect(outcome).toEqual({ kind: 'refused', refusal: { kind: 'cap-reached', rounds: 2 } })
    // And the authorize call spent no review of its own. The three drafts above each spent theirs
    // when they were produced, which is where the review lives since 2026-09-10; what this pins is
    // that reaching the cap costs nothing further, because the cap is the first reason the gate
    // stops at and the verdict it would otherwise consult is already on the draft.
    expect(review.reviewed).toEqual(askedWhileDrafting)
  })

  it('refuses a draft with a mechanical finding before the reviewer is ever asked', async () => {
    // "A check that code can run never goes to an agent" (:808-811). Ordering is the point: the
    // reviewer is a model call, and asking it about a draft a deterministic check already refused
    // spends a judgement on a draft that cannot be written whatever the judgement says.
    const { service, corpus, review, audit } = harness()
    corpus.stored = [
      { wiki: WIKI, path: 'guidelines/node.md', layer: 'L3', content: `# Node\n\n${FREE_LINE}\n` },
    ]
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const draft = await draftedIn(service, chain)

    const outcome = await service.authorize({ chain, id: draft.id, actor: PERSON })

    expect(outcome.kind).toBe('refused')
    expect(outcome.kind === 'refused' ? outcome.refusal.kind : '').toBe('mechanical-check')
    expect(review.reviewed).toEqual([])
    expect(audit.list({ action: 'kb.write.authorize' })[0].detail).toEqual({
      decision: 'refused',
      refusal: 'mechanical-check',
    })
  })

  it('refuses a draft the reviewer refused, and carries the reviewer detail', async () => {
    // Plan decision 2: a successful review is the PRECONDITION of an edit rather than advice, so a
    // refused review ends the draft here instead of travelling on as a warning.
    //
    // Since 2026-09-10 the verdict is the one the draft was PRODUCED with, so the reviewer is set
    // to refuse before the draft is taken. That is also what makes this the other half of the
    // change: the caller was handed this draft with the refusal on it, and authorizing it now
    // fails on the very verdict it was shown, rather than on a reading nobody had seen.
    const { service, review } = harness()
    review.verdict = { kind: 'refused', detail: 'the page contradicts the node guideline' }
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const draft = await draftedIn(service, chain)

    const outcome = await service.authorize({ chain, id: draft.id, actor: PERSON })

    expect(outcome).toEqual({
      kind: 'refused',
      refusal: { kind: 'review-refused', detail: 'the page contradicts the node guideline' },
    })
  })

  it('refuses with writer-unavailable when no grant secret is configured, before anything else', async () => {
    // A deployment that cannot mint a grant cannot authorize anything, and saying so first is the
    // honest order. It is also the fail-closed direction: signing under an empty secret produces a
    // token `verifyWriteGrant` rejects by design (`write-grant.ts:57-66`), so authorizing anyway
    // would hand out a credential that fails at the write instead of a refusal that explains
    // itself.
    //
    // The title used to say "without asking the reviewer" and the assertion used to be an empty
    // reviewer list. Both changed on 2026-09-10 with the review itself: the draft was reviewed
    // when it was produced, so the list is not empty any more, and what this call has to spend
    // nothing on is the authorize decision. The refusal still comes before the stored verdict is
    // ever consulted, which is what the audit row and the untouched reviewer together say.
    const { service, review, audit } = harness({ grantSecret: undefined })
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const draft = await draftedIn(service, chain)
    const askedWhileDrafting = [...review.reviewed]

    const outcome = await service.authorize({ chain, id: draft.id, actor: PERSON })

    // WHICH of the two things a `writer-unavailable` can be missing, because the kind has two
    // producers and they are missing different settings: the writer has no write channel bound,
    // and this one cannot mint a grant. One text for both sent the operator of this case to the
    // wiki credential, which is not what is unset here (`write-gate.ts`'s `renderRefusal`).
    expect(outcome).toEqual({
      kind: 'refused',
      refusal: { kind: 'writer-unavailable', missing: 'grant-secret' },
    })
    expect(review.reviewed).toEqual(askedWhileDrafting)
    expect(audit.list({ action: 'kb.write.authorize' })).toHaveLength(1)
  })

  it('keeps the draft content and the grant out of the audit record', async () => {
    // Only the discriminating facts reach the record, which is the rule `admission.ts:79-81` states
    // for its own detail. A wiki page's text in the audit log would put content nobody governs into
    // a store read by everyone who can read the log, and a grant in there would be a credential
    // written down after it was handed out.
    const { service, audit } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const draft = await draftedIn(service, chain)
    const outcome = await service.authorize({ chain, id: draft.id, actor: PERSON })
    const grant = outcome.kind === 'authorized' ? outcome.grant : ''

    const recorded = JSON.stringify(audit.list({ action: 'kb.write.authorize' }))
    expect(recorded).not.toContain(FREE_LINE)
    expect(recorded).not.toContain(FREE_PATCH)
    expect(recorded).not.toContain(grant)
    // The draft id is in there, as the target: it is a content hash, so it identifies the write
    // without describing it (`write-grant.ts`'s `writeReceipt`).
    expect(recorded).toContain(draft.id)
  })

  it('appends exactly one audit row per authorize call, whatever the verdict', async () => {
    // TWO DRAFTS rather than one draft authorized twice, and the difference is the change of
    // 2026-09-10: the verdict travels ON the draft now, so re-authorizing the same draft after
    // the reviewer changed its mind answers the same thing it answered the first time (which is
    // the point of storing it, asserted in its own case above). A refused row therefore needs a
    // draft that was PRODUCED under a refusing reviewer.
    const { service, workspaces, review, audit } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const approved = await draftedIn(service, chain)

    await service.authorize({ chain, id: approved.id, actor: PERSON })

    review.verdict = { kind: 'refused', detail: 'not yet' }
    workspaces.material = freeMaterial(REVISED_PATCH)
    const refusedDraft = await draftedIn(service, chain)
    await service.authorize({ chain, id: refusedDraft.id, actor: PERSON })

    expect(audit.list({ action: 'kb.write.authorize' }).map((row) => row.outcome)).toEqual([
      'ok',
      'denied',
    ])
  })

  it('refuses an unknown draft and an unknown chain by name, and asks no reviewer about either', async () => {
    const { service, review } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    await draftedIn(service, chain)
    // The one draft that exists was reviewed when it was produced. What must not happen is a
    // reviewer being asked about an id nobody produced, so the comparison is against that list and
    // not against an empty one.
    const askedWhileDrafting = [...review.reviewed]

    await expect(service.authorize({ chain, id: 'f'.repeat(64), actor: PERSON })).rejects.toThrow(
      UnknownDraftError,
    )
    await expect(
      service.authorize({ chain: 'chain-invented', id: 'f'.repeat(64), actor: PERSON }),
    ).rejects.toThrow(UnknownChainError)
    expect(review.reviewed).toEqual(askedWhileDrafting)
  })
})

describe('WriteGateService.confirm', () => {
  it('hands the draft and the grant to the writer and answers what the writer answers', async () => {
    const { service, writer, audit } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const draft = await draftedIn(service, chain)
    const authorized = await service.authorize({ chain, id: draft.id, actor: PERSON })
    const grant = authorized.kind === 'authorized' ? authorized.grant : ''

    const outcome = await service.confirm({ chain, id: draft.id, actor: PERSON, grant })

    expect(outcome).toEqual({ kind: 'written', commit: 'c0ffee1', grantId: 'receipt-1' })
    expect(writer.requests).toHaveLength(1)
    expect(writer.requests[0].grant).toBe(grant)
    expect(writer.requests[0].draft.id).toBe(draft.id)
    expect(audit.list({ action: 'kb.write.confirm' })).toEqual([
      {
        id: expect.any(String),
        at: expect.any(String),
        actor: PERSON,
        action: 'kb.write.confirm',
        target: `${WIKI}/${draft.id}`,
        outcome: 'ok',
        axis: 'connector',
        detail: { decision: 'written' },
      },
    ])
  })

  it('does not re-run the gate, because the grant IS the gate verdict', async () => {
    // The grant was minted by the authorize call that ran the gate, and the writer verifies it
    // (`write-shapes.ts`'s `WikiWriteRequest.grant`). Deciding again here would be two answers to
    // one question, and the second one would be taken on a reviewer verdict and a confirmation
    // that were never part of the decision the grant records. So this asserts the opposite of the
    // usual instinct: with the reviewer now refusing, confirm still hands the write over.
    const { service, review, writer } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const draft = await draftedIn(service, chain)
    const authorized = await service.authorize({ chain, id: draft.id, actor: PERSON })
    const grant = authorized.kind === 'authorized' ? authorized.grant : ''
    review.verdict = { kind: 'refused', detail: 'changed its mind' }

    const outcome = await service.confirm({ chain, id: draft.id, actor: PERSON, grant })

    expect(outcome.kind).toBe('written')
    expect(review.reviewed).toEqual([draft.id])
    expect(writer.requests).toHaveLength(1)
  })

  it('returns and audits a refusal from the writer as the refusal it is', async () => {
    const { service, writer, audit } = harness()
    writer.outcome = {
      kind: 'refused',
      refusal: { kind: 'stale-base', base: BASE, head: 'abc123' },
    }
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const draft = await draftedIn(service, chain)

    const outcome = await service.confirm({ chain, id: draft.id, actor: PERSON, grant: 'anything' })

    expect(outcome).toEqual({
      kind: 'refused',
      refusal: { kind: 'stale-base', base: BASE, head: 'abc123' },
    })
    const [row] = audit.list({ action: 'kb.write.confirm' })
    expect(row.outcome).toBe('denied')
    // The KIND only: the head and the base are facts about the wiki, and the detail says which rule
    // stopped the write rather than restating the draft.
    expect(row.detail).toEqual({ decision: 'refused', refusal: 'stale-base' })
  })

  it('refuses an unknown draft without calling the writer at all', async () => {
    const { service, writer } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    await draftedIn(service, chain)

    await expect(
      service.confirm({ chain, id: 'f'.repeat(64), actor: PERSON, grant: 'anything' }),
    ).rejects.toThrow(UnknownDraftError)
    expect(writer.requests).toEqual([])
  })
})

// The way forward from the `stale-base` refusal above, ruled in by the developer on 2026-09-17
// (ruling 3 of the doc-agent campaign). A live run lost a whole drafting session to a commit that
// touched none of the drafted pages, because the refusal named no route and there was none. What the
// ruling asks for is asserted case by case here: the clone is refreshed and the work re-applied, the
// refreshed draft is REVIEWED AGAIN, it is a NEW draft that needs an authorization of its own, and a
// conflict goes to the agent rather than ending the chain.
describe('WriteGateService.refresh', () => {
  // The commit the wiki has moved to while the chain was open.
  const FETCHED = '3c1d5e7f9a0b2c4d6e8f0a1b3c5d7e9f1a2b4c6d'

  it('answers current and produces nothing while the wiki stands where the chain does', async () => {
    const { service, workspaces, drafts, review } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const draft = await draftedIn(service, chain)

    await expect(service.refresh({ chain, actor: AGENT })).resolves.toEqual({
      kind: 'current',
      head: BASE,
    })

    // Nothing was produced and nobody was asked to read anything: the draft in hand is still the
    // draft, down to its id, so a grant minted for it still names it.
    expect(workspaces.opened[0].refreshCalls).toBe(1)
    expect((await drafts.latest(chain))?.id).toBe(draft.id)
    expect(review.reviewed).toEqual([draft.id])
  })

  it('re-applies on the fetched head, reviews the result again and answers the new draft', async () => {
    const { service, workspaces, drafts, review } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const first = await draftedIn(service, chain)
    workspaces.opened[0].fetched = FETCHED

    const outcome = await service.refresh({ chain, actor: AGENT })

    expect(outcome.kind).toBe('refreshed')
    expect(outcome.kind === 'refreshed' ? outcome.head : '').toBe(FETCHED)
    const refreshed = refreshedDraft(outcome)
    // The base is the commit the workspace now stands on, which is what makes this a different
    // draft: the id is the content hash over `(wiki, base, patch)` (`write-shapes.ts`'s `Draft`).
    expect(refreshed.base).toBe(FETCHED)
    expect(refreshed.id).not.toBe(first.id)
    expect((await drafts.latest(chain))?.id).toBe(refreshed.id)
    // "The draft then goes through review AGAIN": a second reading, of the new draft and not of the
    // one the verdict in the store was about.
    expect(review.reviewed).toEqual([first.id, refreshed.id])
  })

  it('spends none of the chain feedback budget, because nobody asked for this draft', async () => {
    const { service, workspaces, drafts } = harness({}, { cap: 2 })
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    await draftedIn(service, chain)
    workspaces.opened[0].fetched = FETCHED

    const refreshed = refreshedDraft(await service.refresh({ chain, actor: AGENT }))

    // The budget of `UC-KNOW-30` is the requester's for asking, and they asked for nothing here:
    // somebody else committed to the wiki. Charging it would end their request for a reason that
    // has nothing to do with their request.
    expect(refreshed.rounds).toBe(0)
    expect((await drafts.chain(chain))?.rounds).toBe(0)
  })

  it('produces a draft the earlier authorization cannot name', async () => {
    const { service, workspaces } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const first = await draftedIn(service, chain)
    const authorized = await service.authorize({ chain, id: first.id, actor: PERSON })
    const grant = authorized.kind === 'authorized' ? authorized.grant : ''
    workspaces.opened[0].fetched = FETCHED

    const refreshed = refreshedDraft(await service.refresh({ chain, actor: AGENT }))

    // "A refreshed draft is a NEW draft: it needs a fresh authorization and must never ride on the
    // earlier one." Nothing here revokes anything, and nothing has to: a grant names ONE draft in
    // one chain (`write-shapes.ts`'s `WriteGrantPayload`), the writer verifies it against the draft
    // it is handed, and the id it names is not the id of the draft that now exists.
    expect(verifyWriteGrant(grant, SECRET, NOW)?.draftId).toBe(first.id)
    expect(refreshed.id).not.toBe(first.id)

    const again = await service.authorize({ chain, id: refreshed.id, actor: PERSON })
    expect(verifyWriteGrant(again.kind === 'authorized' ? again.grant : '', SECRET, NOW)).toEqual({
      chain,
      draftId: refreshed.id,
      purpose: 'wiki-write',
      exp: NOW + WRITE_GRANT_TTL_MS,
    })
  })

  it('answers the conflict with the pages the agent has to settle, and produces no draft', async () => {
    const { service, workspaces, drafts, review } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const first = await draftedIn(service, chain)
    const workspace = workspaces.opened[0]
    workspace.fetched = FETCHED
    workspace.refreshFails = new WorkspaceConflictError(
      'the wiki moved and this draft does not re-apply cleanly',
      FETCHED,
      [FREE_PAGE, 'memory.md'],
    )

    // An outcome and not a rejection: the workspace moved, the work is in it, and what is left is
    // the judgement the ruling gives to the agent ("the agent resolves them itself").
    await expect(service.refresh({ chain, actor: AGENT })).resolves.toEqual({
      kind: 'conflicted',
      head: FETCHED,
      paths: [FREE_PAGE, 'memory.md'],
      // The KINDS beside the paths, which the outcome used to drop. `merged` for both, because the
      // three-argument `WorkspaceConflictError` above defaults to it: that is the case the single
      // old sentence described, and the only one a caller who knew nothing about the kinds could
      // have meant. The case below is the one that arranges the other two.
      collisions: [
        { path: FREE_PAGE, kind: 'merged' },
        { path: 'memory.md', kind: 'merged' },
      ],
    })
    expect((await drafts.latest(chain))?.id).toBe(first.id)
    expect(review.reviewed).toEqual([first.id])
  })

  it('answers the new draft on the next refresh, once the agent has settled the pages', async () => {
    const { service, workspaces, drafts } = harness({}, { cap: 2 })
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const first = await draftedIn(service, chain)
    const workspace = workspaces.opened[0]
    workspace.fetched = FETCHED
    workspace.refreshFails = new WorkspaceConflictError('does not re-apply cleanly', FETCHED, [
      FREE_PAGE,
    ])
    await service.refresh({ chain, actor: AGENT })

    // The agent settles the pages in the workspace and asks again. The second refresh re-applies
    // nothing, because the clone already stands on the fetched commit, so it is the cheap answer
    // and it is still the one that produces the draft.
    workspace.refreshFails = undefined
    workspaces.material = freeMaterial(REVISED_PATCH)
    const settled = refreshedDraft(await service.refresh({ chain, actor: AGENT }))

    expect(settled.base).toBe(FETCHED)
    expect(settled.id).not.toBe(first.id)
    // And the round budget is untouched by the collision from beginning to end.
    expect((await drafts.chain(chain))?.rounds).toBe(0)
  })

  it('answers the capped exit on a chain whose rounds have ended', async () => {
    const { service, workspaces } = harness({}, { cap: 1 })
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    await draftedIn(service, chain)
    workspaces.material = freeMaterial(REVISED_PATCH)
    const second = await draftedIn(service, chain)
    expect((await service.draft({ chain, actor: AGENT })).kind).toBe('capped')
    workspaces.opened[0].fetched = FETCHED

    const outcome = await service.refresh({ chain, actor: AGENT })

    // `UC-KNOW-30` ends the rounds and the flagged draft waits for the user, whatever the wiki does
    // afterwards. The workspace is still moved, so a chain that is opened again starts from the
    // wiki as it now stands.
    expect(outcome).toEqual({
      kind: 'capped',
      draft: expect.objectContaining({ id: second.id, capped: true }),
      cap: 1,
    })
    expect(workspaces.opened[0].refreshCalls).toBe(1)
  })

  it('refuses a caller that did not open the chain, before it touches the workspace', async () => {
    const { service, workspaces } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    await draftedIn(service, chain)

    // A refresh moves the tree every later draft of the chain is taken from, so a stranger holding
    // a chain id could move another party's workspace out from under the draft they are having
    // confirmed. Same rule as `draft`, `feedback` and `dispose`.
    await expect(service.refresh({ chain, actor: THIRD })).rejects.toThrow(ForeignChainError)
    expect(workspaces.opened[0].refreshCalls).toBe(0)
  })

  // The kinds, which the outcome used to drop between the adapter and its caller. The reader that
  // settles a collision is a model, and two of the three kinds leave NO marker in the page: an agent
  // handed paths alone opens a `restored` page, finds it reads cleanly, and reports it settled
  // without having decided anything.
  it('carries the kind of every disagreement, not only the pages that carry one', async () => {
    const { service, workspaces } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    await draftedIn(service, chain)
    const workspace = workspaces.opened[0]
    workspace.fetched = FETCHED
    workspace.refreshFails = new WorkspaceConflictError(
      'the wiki moved and this draft does not re-apply cleanly',
      FETCHED,
      [FREE_PAGE, 'memory.md'],
      [
        { path: FREE_PAGE, kind: 'restored' },
        { path: 'memory.md', kind: 'held-back' },
      ],
    )

    const outcome = await service.refresh({ chain, actor: AGENT })

    expect(outcome).toEqual({
      kind: 'conflicted',
      head: FETCHED,
      paths: [FREE_PAGE, 'memory.md'],
      collisions: [
        { path: FREE_PAGE, kind: 'restored' },
        { path: 'memory.md', kind: 'held-back' },
      ],
    })
  })

  // The half of the 2026-09-18 rule that makes the recovery reachable at all. A chain the
  // documentation agent opens is opened under a service actor, so an opener-only refresh is a
  // refresh no person can call: the `stale-base` refusal is held by the party the chain was opened
  // FOR, and it tells them to refresh this chain.
  it('lets the party the chain was opened for refresh it, and hands them the re-applied draft', async () => {
    const { service, workspaces, drafts, review } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT, requestedBy: PERSON })
    const first = await draftedIn(service, chain)
    workspaces.opened[0].fetched = FETCHED

    const refreshed = refreshedDraft(await service.refresh({ chain, actor: PERSON }))

    // WITHOUT THIS the call raises `ForeignChainError` and the workspace is never touched, which is
    // the state the refusal's own message promised a way out of for a day: the person is told to
    // refresh the chain and every route that could do it answers 404 to them.
    expect(workspaces.opened[0].refreshCalls).toBe(1)
    expect(refreshed.base).toBe(FETCHED)
    expect(refreshed.id).not.toBe(first.id)
    expect((await drafts.latest(chain))?.id).toBe(refreshed.id)
    // The draft goes through review AGAIN, whichever of the two parties asked for the refresh: the
    // draft is produced under the chain's opener and nothing about it is taken from the caller.
    expect(review.reviewed).toEqual([first.id, refreshed.id])
  })

  it('still refuses a third party on a chain that records a requester', async () => {
    const { service, workspaces } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT, requestedBy: PERSON })
    await draftedIn(service, chain)

    // Two recorded parties and not "anyone but the opener": the rule `authorize` carried before the
    // 2026-09-18 ruling would let any authenticated caller move the tree somebody else's draft is
    // taken from.
    await expect(service.refresh({ chain, actor: THIRD })).rejects.toThrow(ForeignChainError)
    expect(workspaces.opened[0].refreshCalls).toBe(0)
  })

  it('lets a failure that is not a conflict through as itself', async () => {
    const { service, workspaces, drafts } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const first = await draftedIn(service, chain)
    workspaces.opened[0].refreshFails = new Error('git fetch of wiki "general-wiki" failed')

    // An unreachable wiki is a fact about this deployment rather than about the draft, and it has
    // no outcome of its own on this seam: it travels as the error it is.
    await expect(service.refresh({ chain, actor: AGENT })).rejects.toThrow(/fetch/)
    expect((await drafts.latest(chain))?.id).toBe(first.id)
  })
})

// A restart empties the map of workspaces while the store keeps the chain and its drafts. `reopen`
// is the way back: the port builds the tree again from the latest stored draft, and the gate holds
// it as it held the one it opened, so a refresh can move the draft onto the wiki as it now stands.
describe('WriteGateService.reopen', () => {
  const FETCHED = '3c1d5e7f9a0b2c4d6e8f0a1b3c5d7e9f1a2b4c6d'

  // A port that can rebuild a workspace, as the git one can. The plain fake cannot, which is the
  // port a deployment without a git workspace has.
  class ReopeningWorkspacePort extends FakeWorkspacePort {
    readonly reopened: { wiki: string; chain: string; at: { base: string; patch: string } }[] = []
    reopenFails?: Error
    // Held open until a case releases it, so two calls can be in flight at once.
    gate: Promise<void> = Promise.resolve()

    async reopen(
      wiki: string,
      chain: string,
      at: { base: string; patch: string },
    ): Promise<WriteWorkspace> {
      this.reopened.push({ wiki, chain, at })
      await this.gate
      if (this.reopenFails) throw this.reopenFails
      const workspace = new FakeWorkspace(
        chain,
        wiki,
        at.base,
        `${WORKSPACES_ROOT}/${chain}`,
        // The pages as the port's material carries them, the way the real one reads them off disk.
        () => ({ ...this.material, wiki, base: at.base, patch: at.patch }),
      )
      this.opened.push(workspace)
      return workspace
    }
  }

  // The same store, reviewer, writer, corpus and audit behind a NEW service: what a restarted
  // process has, with an empty workspace map.
  function restarted(h: Harness, workspaces: WriteWorkspacePort): WriteGateService {
    return new WriteGateService(h.drafts, workspaces, h.review, h.writer, h.corpus, h.audit, {
      grantSecret: SECRET,
      now: () => NOW,
    })
  }

  it('rebuilds the workspace from the latest stored draft, and a refresh then answers on it', async () => {
    const h = harness()
    const { chain } = await h.service.openChain({ wiki: WIKI, actor: AGENT })
    const draft = await draftedIn(h.service, chain)
    const port = new ReopeningWorkspacePort()
    const service = restarted(h, port)
    await expect(service.refresh({ chain, actor: AGENT })).rejects.toBeInstanceOf(
      WorkspaceGoneError,
    )

    await service.reopen({ chain, actor: AGENT })

    expect(port.reopened).toEqual([
      { wiki: WIKI, chain, at: { base: draft.base, patch: draft.patch } },
    ])
    port.opened[0].fetched = FETCHED
    const refreshed = refreshedDraft(await service.refresh({ chain, actor: AGENT }))
    expect(refreshed.base).toBe(FETCHED)
    expect(refreshed.patch).toBe(draft.patch)
  })

  it('leaves a workspace it already holds alone', async () => {
    const port = new ReopeningWorkspacePort()
    const h = harness()
    const service = restarted(h, port)
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    await draftedIn(service, chain)

    await service.reopen({ chain, actor: AGENT })

    expect(port.reopened).toEqual([])
  })

  it('refuses a caller that is neither the opener nor the party the chain was opened for', async () => {
    const h = harness()
    const { chain } = await h.service.openChain({ wiki: WIKI, actor: AGENT })
    await draftedIn(h.service, chain)
    const port = new ReopeningWorkspacePort()

    await expect(restarted(h, port).reopen({ chain, actor: THIRD })).rejects.toBeInstanceOf(
      ForeignChainError,
    )
    expect(port.reopened).toEqual([])
  })

  it('says the workspace is gone when the port cannot rebuild one', async () => {
    const h = harness()
    const { chain } = await h.service.openChain({ wiki: WIKI, actor: AGENT })
    await draftedIn(h.service, chain)

    await expect(
      restarted(h, new FakeWorkspacePort()).reopen({ chain, actor: AGENT }),
    ).rejects.toBeInstanceOf(WorkspaceGoneError)
  })

  it('says the workspace is gone for a chain that holds no draft to rebuild it from', async () => {
    const h = harness()
    const { chain } = await h.service.openChain({ wiki: WIKI, actor: AGENT })
    const port = new ReopeningWorkspacePort()

    await expect(restarted(h, port).reopen({ chain, actor: AGENT })).rejects.toBeInstanceOf(
      WorkspaceGoneError,
    )
    expect(port.reopened).toEqual([])
  })

  // Without a restart the gate still holds the workspace, but the reaper may have removed its
  // directory. The refresh then answers that the workspace is gone, and lets go of it, so `reopen`
  // builds it again instead of returning early on a workspace that only exists in the map.
  it('treats a held workspace whose directory is missing as gone, and rebuilds it', async () => {
    const port = new ReopeningWorkspacePort()
    const h = harness()
    const service = restarted(h, port)
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const draft = await draftedIn(service, chain)
    port.opened[0].refreshFails = new WorkspaceDirectoryMissingError('the directory is gone')

    await expect(service.refresh({ chain, actor: AGENT })).rejects.toBeInstanceOf(
      WorkspaceGoneError,
    )
    await service.reopen({ chain, actor: AGENT })

    expect(port.reopened).toEqual([
      { wiki: WIKI, chain, at: { base: draft.base, patch: draft.patch } },
    ])
    port.opened[1].fetched = FETCHED
    expect(refreshedDraft(await service.refresh({ chain, actor: AGENT })).base).toBe(FETCHED)
  })

  // A force push that took the draft's base out of the wiki: nothing can be rebuilt, which is the
  // workspace being gone for good, not a server failure.
  it('answers that the workspace is gone when the draft base is no longer in the wiki', async () => {
    const h = harness()
    const { chain } = await h.service.openChain({ wiki: WIKI, actor: AGENT })
    await draftedIn(h.service, chain)
    const port = new ReopeningWorkspacePort()
    port.reopenFails = new DraftBaseUnreachableError('the base is gone')

    await expect(restarted(h, port).reopen({ chain, actor: AGENT })).rejects.toBeInstanceOf(
      WorkspaceGoneError,
    )
  })

  // Two redrafts of one held draft at the same moment: each would build the directory under the
  // same name and remove the other's. The second waits for the first and builds nothing.
  it('builds one workspace for two concurrent calls', async () => {
    const h = harness()
    const { chain } = await h.service.openChain({ wiki: WIKI, actor: AGENT })
    await draftedIn(h.service, chain)
    const port = new ReopeningWorkspacePort()
    let release: () => void = () => undefined
    port.gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const service = restarted(h, port)

    const both = Promise.all([
      service.reopen({ chain, actor: AGENT }),
      service.reopen({ chain, actor: AGENT }),
    ])
    release()
    await both

    expect(port.reopened).toHaveLength(1)
    await expect(service.refresh({ chain, actor: AGENT })).resolves.toMatchObject({
      kind: 'current',
    })
  })
})

describe('WriteGateService.release', () => {
  it('drops the in-memory hold at once so a reaped workspace is gone, and keeps the chain record', async () => {
    const { service, drafts } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    await draftedIn(service, chain)

    expect(service.release(chain)).toBe(true)
    expect(service.release(chain)).toBe(false)
    expect(service.release('chain-never-opened')).toBe(false)

    await expect(service.draft({ chain, actor: AGENT })).rejects.toThrow(WorkspaceGoneError)
    expect(await drafts.chain(chain)).toBeDefined()
  })
})

describe('WriteGateService.dispose', () => {
  it('disposes the workspace once and is idempotent, including for a chain it never held', async () => {
    // `UC-KNOW-10` ends the life of a draft nobody authorizes and `WP-40.5` decides when, so this
    // only has to be reachable (`write-shapes.ts`'s `WriteWorkspace.dispose`). Idempotent because
    // the caller that decides when is not this package, and a second call must not become a second
    // teardown.
    const { service, workspaces } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })

    await service.dispose({ chain, actor: AGENT })
    await service.dispose({ chain, actor: AGENT })
    await service.dispose({ chain: 'chain-never-opened', actor: AGENT })

    expect(workspaces.opened[0].disposals).toBe(1)
  })

  it('forgets the workspace and the chain, so a disposed chain drafts nothing more', async () => {
    // **Changed expectation.** This case used to assert `WorkspaceGoneError` here, and that encoded
    // the bug: it was the right answer only because disposal left the chain record standing, which
    // is exactly what let a disposed chain still be authorized and its draft still be pushed. Now
    // the end of a chain ends the chain, so the refusal is the one an unknown chain gets, which is
    // the honest answer for an id that no longer names anything. `WorkspaceGoneError` keeps its own
    // case below, in the state that really is "chain known, tree gone": a teardown that failed.
    const { service, workspaces, drafts } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    await draftedIn(service, chain)

    await service.dispose({ chain, actor: AGENT })

    await expect(service.draft({ chain, actor: AGENT })).rejects.toThrow(UnknownChainError)
    // No workspace was opened by the refused call, so a caller knocking on a disposed chain cannot
    // resurrect one by asking.
    expect(workspaces.opened).toHaveLength(1)
    expect(await drafts.chain(chain)).toBeUndefined()
  })

  it('refuses to dispose a chain another party opened, and leaves its workspace standing', async () => {
    // The hole this closes: disposal ends the life of the tree a chain's next draft is taken from
    // (`UC-KNOW-10`), so a stranger able to dispose by id alone could delete the workspace another
    // party is drafting in and leave that party with a chain that answers `WorkspaceGoneError`
    // forever. The second assertion is the one that matters: the workspace is still there, so the
    // refusal happened before the teardown rather than after it.
    const { service, workspaces } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })

    await expect(service.dispose({ chain, actor: THIRD })).rejects.toThrow(ForeignChainError)
    expect(workspaces.opened[0].disposals).toBe(0)

    await service.dispose({ chain, actor: AGENT })
    expect(workspaces.opened[0].disposals).toBe(1)
  })

  it('ends the chain itself, so a disposed chain authorizes nothing and writes nothing', async () => {
    // The hole this closes: disposal ended the WORKSPACE and left the chain record and every draft
    // of it in the store, and neither `authorize` nor `confirm` needs a workspace. So a chain whose
    // life had been ended could still mint a grant and still push a page, which is the half of
    // `UC-KNOW-10` that matters: "When the harness ends the life of that draft ... And the knowledge
    // base holds no record of the change" (know-knowledge-and-context-architecture.md:276-281). A
    // lifecycle that ends the directory and not the authorization ends the cheaper half.
    //
    // The refusal is the one an unknown chain gets, which is the honest answer: after the end there
    // is no chain of that id, and a caller holding a stale id is in exactly the position of one
    // holding an invented one.
    const { service, drafts, writer } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const draft = await draftedIn(service, chain)

    await service.dispose({ chain, actor: AGENT })

    await expect(service.authorize({ chain, id: draft.id, actor: PERSON })).rejects.toThrow(
      UnknownChainError,
    )
    await expect(
      service.confirm({ chain, id: draft.id, actor: PERSON, grant: 'anything' }),
    ).rejects.toThrow(UnknownChainError)
    expect(writer.requests).toEqual([])
    expect(await drafts.chain(chain)).toBeUndefined()
    expect(await drafts.get(chain, draft.id)).toBeUndefined()
    // Still idempotent now that the record goes too: the second call finds no chain and answers
    // done, rather than tearing a workspace down twice or refusing what already happened.
    await expect(service.dispose({ chain, actor: AGENT })).resolves.toBeUndefined()
  })

  it('ends one chain without ending another', async () => {
    // Two chains are two workspaces, two budgets and two histories, and they can hold a
    // byte-identical draft under one id (plan 5.1 point 2). So the end of one has to be addressed to
    // that chain: a teardown that reached for the draft id would authorize nothing in the chain
    // nobody disposed.
    const { service, workspaces, drafts } = harness()
    const mine = await service.openChain({ wiki: WIKI, actor: AGENT })
    const yours = await service.openChain({ wiki: WIKI, actor: AGENT })
    const kept = await draftedIn(service, yours.chain)

    await service.dispose({ chain: mine.chain, actor: AGENT })

    expect(await drafts.chain(yours.chain)).toBeDefined()
    expect(
      await service.authorize({ chain: yours.chain, id: kept.id, actor: PERSON }),
    ).toMatchObject({ kind: 'authorized' })
    expect(workspaces.opened[1].disposals).toBe(0)
  })

  it('keeps the chain record when the workspace teardown fails', async () => {
    // The order inside `dispose`: the tree first, the record last. A teardown that throws leaves a
    // directory on disk, and the record is what says that directory belongs to a chain that existed,
    // so losing the record first would leave the leak with nothing naming it. The chain is still
    // ended for drafting all the same, because the workspace is forgotten before the teardown is
    // awaited, so nothing new comes out of a half-torn tree.
    const { service, workspaces, drafts } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    workspaces.opened[0].disposeFails = new Error('the clone could not be removed')

    await expect(service.dispose({ chain, actor: AGENT })).rejects.toThrow(
      'the clone could not be removed',
    )

    expect(await drafts.chain(chain)).toBeDefined()
    // This is the state `WorkspaceGoneError` is for: the chain is known and this process holds no
    // tree for it. And the refused call costs nothing, which is the rule a draft after the first has
    // to follow: the workspace is resolved before the round is spent, or a caller knocking on a
    // chain that can never produce a draft would burn the budget of `UC-KNOW-30` doing it.
    await expect(service.draft({ chain, actor: AGENT })).rejects.toThrow(WorkspaceGoneError)
    expect((await drafts.chain(chain))?.rounds).toBe(0)
  })
})

describe('WriteGateService, the chain belongs to the party that opened it', () => {
  // What the refusal may say. A message that echoed the recorded opener back would answer the one
  // question a stranger holding a chain id still has, which is whose chain it is and therefore whom
  // to name in a `confirmedBy` field; and a message that echoed the caller would put the same name
  // into every log the refusal reaches. So the sentence carries the RULE and no party at all.
  it('names neither party in the refusal, on all three calls', async () => {
    const { service } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    // A real draft id, so the feedback call is refused for the chain it names rather than for a
    // draft nobody produced: that other refusal names no party either, and it would pass this case
    // without the ownership check existing at all.
    const draft = await draftedIn(service, chain)

    const messages = await Promise.all(
      [
        service.draft({ chain, actor: THIRD }),
        service.feedback({ chain, id: draft.id, actor: THIRD }),
        service.dispose({ chain, actor: THIRD }),
      ].map((call) =>
        call.then(
          () => '',
          (err: Error) => err.message,
        ),
      ),
    )

    expect(messages).toHaveLength(3)
    for (const message of messages) {
      expect(message).not.toBe('')
      expect(message).not.toContain(AGENT)
      expect(message).not.toContain(THIRD)
    }
  })
})

// The developer's ruling of 2026-09-18: only the person who commissioned a draft may confirm it.
//
// What it overturns and what it must not break are the same shape from two sides, so both are
// asserted here. The write lane asked one question about a confirmation, "is this somebody other
// than the opener", and a page-lane chain is opened under a CONSTANT SERVICE ACTOR rather than
// under a person, so every human but one satisfied it. On the session lane the caller opens under
// its own name, and there the older rule is the only one that works at all: the requester IS the
// opener there, and nobody can be their own second party.
describe('WriteGateService, the party a chain was opened for', () => {
  // The session lane's opener, frozen to this name over MCP (`mcp-server.factory.ts`). It is not a
  // person, which is the whole reason the two lanes need two rules.
  const MCP = 'mcp-service'

  it('refuses a second person the grant for a draft somebody else asked for, and mints nothing', async () => {
    // THE case of this unit, and it is a measurement rather than a hypothetical. MEASURED on
    // 2026-09-17 against the running deployment: a second authenticated person received a valid
    // single-use write grant for another person's draft over
    // `POST /api/kb/write/drafts/:id/authorize`, HTTP 200 and `kind: authorized`.
    //
    // The draft here is FREE, which is the half that made it worse than a loose confirmation:
    // `decideWrite` asks a free draft for no confirmation at all, so nothing on the path ever
    // weighed one person against another and `judgeConfirmation` was never even reached. That is
    // why this rule lives at the door and not inside the confirmation.
    const { service, writer } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT, requestedBy: PERSON })
    const draft = await draftedIn(service, chain)

    await expect(service.authorize({ chain, id: draft.id, actor: THIRD })).rejects.toThrow(
      ForeignChainError,
    )
    expect(writer.requests).toEqual([])
  })

  it('refuses the same stranger at confirm, so a grant that leaks is worth nothing', async () => {
    // The second door. A rule that held on one of the two would be a property of a route rather
    // than of the system, and that is exactly the defect this fix answers: a grant travels in an
    // HTTP response, in a front end's state and in an agent's transcript, so a grant picked up by
    // somebody else would otherwise be a write by whoever picked it up. The grant used here is the
    // REAL one the requester was minted, so nothing about this case is the grant being invalid.
    const { service, writer } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT, requestedBy: PERSON })
    const draft = await draftedIn(service, chain)
    const authorized = await service.authorize({ chain, id: draft.id, actor: PERSON })
    const grant = authorized.kind === 'authorized' ? authorized.grant : ''
    expect(grant).not.toBe('')

    await expect(service.confirm({ chain, id: draft.id, actor: THIRD, grant })).rejects.toThrow(
      ForeignChainError,
    )
    expect(writer.requests).toEqual([])
  })

  it('tells a stranger nothing: the same refusal whether or not the chain holds a draft', async () => {
    // The refusal has to be as unhelpful as its neighbours. A caller that could tell "this chain
    // holds no draft" from "this chain is not yours" would be able to watch somebody else's chain
    // from outside, and the id it needs for that travels in responses and logs. So the check runs
    // BEFORE the draft is resolved, both answers are the same error, and the sentence names neither
    // party (`ForeignChainError`).
    const { service } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT, requestedBy: PERSON })
    const anId = 'f'.repeat(64)

    const empty = await service.authorize({ chain, id: anId, actor: THIRD }).then(
      () => undefined,
      (err: Error) => err,
    )
    const draft = await draftedIn(service, chain)
    const holding = await service.authorize({ chain, id: draft.id, actor: THIRD }).then(
      () => undefined,
      (err: Error) => err,
    )

    expect(empty).toBeInstanceOf(ForeignChainError)
    expect(holding).toBeInstanceOf(ForeignChainError)
    expect((holding as Error).message).toBe((empty as Error).message)
    for (const name of [AGENT, PERSON, THIRD]) {
      expect((holding as Error).message).not.toContain(name)
    }
  })

  it('keeps the four eyes of UC-KNOW-12: the service actor opens, the person who asked confirms', async () => {
    // The property the ruling must not cost. The confirmation is still weighed as an act of a
    // SECOND party (`judgeConfirmation`), and the two parties on the page lane are the service
    // actor that opened the chain and the person who asked for the draft. A forced draft, so the
    // confirmation is actually consulted rather than skipped.
    const { service, workspaces } = harness()
    workspaces.material = removalMaterial()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT, requestedBy: PERSON })
    const draft = await draftedIn(service, chain)

    const outcome = await service.authorize({
      chain,
      id: draft.id,
      actor: PERSON,
      confirmedBy: PERSON,
    })

    expect(outcome.kind).toBe('authorized')
  })

  it('refuses the opener of a chain it opened for somebody else, on a free draft as well', async () => {
    // The other half of the four eyes, and it now fails one step earlier than it used to: the
    // service actor is not the party this chain was opened for, so it is refused at the door
    // whatever it writes into `confirmedBy` and whatever the draft's class is. Before the ruling a
    // FREE draft authorized by the opener was allowed, because a free draft is asked for no
    // confirmation at all.
    const { service } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT, requestedBy: PERSON })
    const draft = await draftedIn(service, chain)

    await expect(
      service.authorize({ chain, id: draft.id, actor: AGENT, confirmedBy: AGENT }),
    ).rejects.toThrow(ForeignChainError)
  })

  it('leaves the session lane at "any second party, and never the opener"', async () => {
    // The lane this rule must not reach. Over MCP the caller opens the chain under its own name,
    // so the party that asked and the party that opened are ONE, and a requester recorded there
    // binds the confirmation to the opener. Read literally, the ruling would let the agent confirm
    // its own draft and the forced class of `UC-KNOW-12` would be decoration. So two names that are
    // one party record no requester at all, and the older rule stands.
    const { service, workspaces } = harness()
    workspaces.material = removalMaterial()
    const { chain } = await service.openChain({ wiki: WIKI, actor: MCP, requestedBy: MCP })
    const draft = await draftedIn(service, chain, MCP)

    // The agent cannot confirm its own draft, which is the property that would have been lost.
    expect(await service.authorize({ chain, id: draft.id, actor: MCP, confirmedBy: MCP })).toEqual({
      kind: 'refused',
      refusal: {
        kind: 'needs-human-confirmation',
        reasons: [{ kind: 'removal', path: REMOVED_PAGE, removes: 'page' }],
        offered: 'the-opener',
      },
    })
    // And a person who is not the opener still can, which is what `UC-KNOW-10` asks of this lane:
    // the session produces a draft under the service principal and a person authorizes it
    // afterwards over the authenticated route.
    const byPerson = await service.authorize({
      chain,
      id: draft.id,
      actor: PERSON,
      confirmedBy: PERSON,
    })
    expect(byPerson.kind).toBe('authorized')
  })

  it('leaves a chain opened for nobody in particular open to any second party', async () => {
    // Every chain opened over `POST /api/kb/write/chains` is this one: the caller opens it for
    // itself and names nobody, so there is no requester to bind to and the two-party rule is
    // untouched. Without this half the fix would read as "the requester rule" while actually being
    // "authorize is closed unless somebody remembered a field".
    const { service } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT })
    const draft = await draftedIn(service, chain)

    const outcome = await service.authorize({ chain, id: draft.id, actor: THIRD })

    expect(outcome.kind).toBe('authorized')
  })
})

describe('the prompt the chain was opened with', () => {
  it('reaches the reviewer as the caller signal of the request', async () => {
    const { service, review } = harness()
    const chain = await service.openChain({
      wiki: WIKI,
      actor: AGENT,
      userPrompt: 'document the retro decision',
    })
    await draftedIn(service, chain.chain)
    expect(review.requests).toHaveLength(1)
    expect(review.requests[0].userPrompt).toBe('document the retro decision')
  })

  it('is absent on a chain opened without one, which is what Station 6 looks like', async () => {
    const { service, review } = harness()
    const chain = await service.openChain({ wiki: WIKI, actor: AGENT })
    await draftedIn(service, chain.chain)
    expect(review.requests[0].userPrompt).toBeUndefined()
  })
})

describe('the ticket the chain was opened with', () => {
  // Station 6's oracle for removals (`UC-S6-7`, `UC-DOCGL-2`): the reviewer has to be handed the
  // same input set the main agent drafted from, on the first draft and on every revision after it.
  const TICKET = {
    ref: 'WO-1',
    details: 'the ticket as written',
    agreedSpecs: ['spec-1 v2: the agreed text'],
    mergeRequestComments: [],
    implementationSummary: 'the station reads the release record',
    commits: [{ hash: 'abc1234', repository: 'ai-workbench' }],
  }

  it('reaches the reviewer of the first draft and of every revision after it', async () => {
    const { service, review, workspaces } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT, ticket: TICKET })
    const first = await draftedIn(service, chain)
    workspaces.material = freeMaterial(REVISED_PATCH)
    await revisedIn(service, chain, first.id)

    expect(review.requests.length).toBeGreaterThanOrEqual(2)
    for (const request of review.requests) {
      expect(request.ticket).toEqual(TICKET)
      expect(request).not.toHaveProperty('userPrompt')
    }
  })

  // A held station 6 draft moved onto the current wiki (the held-draft page's redraft) is reviewed
  // again, against the same oracle the chain was opened with. Nothing of the old verdict carries.
  it('reaches the reviewer of a draft the refresh produced', async () => {
    const { service, review, workspaces } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT, ticket: TICKET })
    const first = await draftedIn(service, chain)
    workspaces.opened[0].fetched = '3c1d5e7f9a0b2c4d6e8f0a1b3c5d7e9f1a2b4c6d'

    const refreshed = refreshedDraft(await service.refresh({ chain, actor: AGENT }))

    expect(review.reviewed).toEqual([first.id, refreshed.id])
    expect(review.requests[review.requests.length - 1].ticket).toEqual(TICKET)
  })

  // The ticket carries comments, a merge request description and a diff. It is kept exactly as
  // long as the chain lives: ending the chain removes the record that holds it.
  it('goes with the chain when the chain ends', async () => {
    const { service } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT, ticket: TICKET })
    expect((await service.chainOf(chain))?.ticket).toEqual(TICKET)
    await service.dispose({ chain, actor: AGENT })
    expect(await service.chainOf(chain)).toBeUndefined()
  })

  it('is absent on a chain opened without one, which is what the documentation agent looks like', async () => {
    const { service, review } = harness()
    const { chain } = await service.openChain({ wiki: WIKI, actor: AGENT, userPrompt: 'p' })
    await draftedIn(service, chain)
    expect(review.requests[0]).not.toHaveProperty('ticket')
  })
})

describe('the feedback rounds the reviewer judges the draft against', () => {
  // THE HOLE THIS CLOSES. `ChainRecord.userPrompt` is written once, at `openChain`, and the review
  // of every later draft was handed that one sentence: a revised draft was judged against the
  // opening prompt of the chain, so a section the user asked for in round two read as an addition
  // nobody wanted, and a removal asked for in round two was sorted as "not covered by the user
  // prompt" by the reviewer's own lane 6.

  it('carries the rounds into the review of the draft they produced, in order', async () => {
    const { service, review, workspaces } = harness()
    const { chain } = await service.openChain({
      wiki: WIKI,
      actor: AGENT,
      userPrompt: 'document the rollout CLI',
    })
    const first = await draftedIn(service, chain)
    // A first draft has none, and the request it produces is the one it always was.
    expect(review.requests[0].feedback).toBeUndefined()

    workspaces.material = freeMaterial(REVISED_PATCH)
    await service.feedback({
      chain,
      id: first.id,
      actor: AGENT,
      text: 'drop the exit code table',
    })

    const seen = review.requests[review.requests.length - 1]
    // The opening prompt is untouched beside it: it is still the caller signal, and the round is
    // what the revision was asked to do.
    expect(seen.userPrompt).toBe('document the rollout CLI')
    expect(seen.feedback).toEqual(['drop the exit code table'])
  })

  it('keeps every round of the chain, so an earlier ask still covers what it asked for', async () => {
    // Two rounds, and the second review sees both. Only the last round would leave a removal asked
    // for in round one looking like one nobody asked for, which is the same defect one round later.
    const { service, review, workspaces } = harness()
    const { chain } = await service.openChain({
      wiki: WIKI,
      actor: AGENT,
      userPrompt: 'document the rollout CLI',
    })
    const first = await draftedIn(service, chain)

    workspaces.material = freeMaterial(REVISED_PATCH)
    const second = await revisedInWith(service, chain, first.id, 'drop the exit code table')
    workspaces.material = freeMaterial(ADD_RULE_PATCH, RETRO_WITH_RULE)
    await revisedInWith(service, chain, second.id, 'name the four exit codes in prose instead')

    expect(review.requests[review.requests.length - 1].feedback).toEqual([
      'drop the exit code table',
      'name the four exit codes in prose instead',
    ])
  })

  it('records nothing for a blank text and nothing for a stranger', async () => {
    // A blank round would claim an ask nobody made, and the PRESENCE of a round is what the
    // reviewer reads as "the user asked for this". And a chain belongs to the party that opened
    // it, so a stranger holding its id puts no line into the request another party's reviewer
    // judges against: the ownership check runs before anything is recorded.
    const { service, review, workspaces } = harness()
    const { chain } = await service.openChain({
      wiki: WIKI,
      actor: AGENT,
      userPrompt: 'document the rollout CLI',
    })
    const first = await draftedIn(service, chain)

    await expect(
      service.feedback({ chain, id: first.id, actor: THIRD, text: 'remove the governance page' }),
    ).rejects.toThrow(ForeignChainError)

    workspaces.material = freeMaterial(REVISED_PATCH)
    await service.feedback({ chain, id: first.id, actor: AGENT, text: '   ' })

    expect(review.requests[review.requests.length - 1].feedback).toBeUndefined()
  })

  it('forgets them with the chain, so the next chain inherits no rounds of the last one', async () => {
    const { service, review, workspaces } = harness()
    const { chain } = await service.openChain({
      wiki: WIKI,
      actor: AGENT,
      userPrompt: 'document the rollout CLI',
    })
    const first = await draftedIn(service, chain)
    workspaces.material = freeMaterial(REVISED_PATCH)
    await service.feedback({ chain, id: first.id, actor: AGENT, text: 'drop the exit code table' })
    await service.dispose({ chain, actor: AGENT })

    const next = await service.openChain({
      wiki: WIKI,
      actor: AGENT,
      userPrompt: 'document the rollout CLI again',
    })
    await draftedIn(service, next.chain)

    expect(review.requests[review.requests.length - 1].feedback).toBeUndefined()
  })
})

describe('the configured feedback cap this service holds', () => {
  // A draft carries the rounds it has SPENT, and the cap left this service only on the `capped`
  // outcome, which is the one answer that no longer needs a number. So a caller telling a person
  // how many rounds are left had to guess `DEFAULT_FEEDBACK_CAP`, which is an invention rather
  // than this deployment's number.

  it('answers the cap the store was configured with', () => {
    expect(harness({}, { cap: 3 }).service.feedbackCap).toBe(3)
  })

  it('answers a configured zero rather than the default, because zero is a deployment', () => {
    expect(harness({}, { cap: 0 }).service.feedbackCap).toBe(0)
  })

  it('reads the store rather than holding a number of its own', () => {
    // The store is where the rounds actually end (`InMemoryDraftStore.spendRound`), so the two
    // cannot disagree about the bound the person is told.
    const { service, drafts } = harness({}, { cap: 4 })
    expect(service.feedbackCap).toBe(drafts.cap)
    expect(harness().service.feedbackCap).toBe(DEFAULT_FEEDBACK_CAP)
  })
})
