import { ucScenario } from '../../testing/uc-scenario'
import { AuditStore } from '../../audit/audit.store'
import { InMemoryDraftStore } from './draft-store'
import { WriteGateService } from './write-gate.service'
import type { WriteCorpusPort } from './write-corpus'
import type {
  CorpusPage,
  DocReviewPort,
  DocReviewRequest,
  Draft,
  FeedbackOutcome,
  ReviewVerdict,
  WikiWriteOutcome,
  WikiWriteRequest,
  WikiWriterPort,
  WorkspaceMaterial,
  WriteWorkspace,
  WriteWorkspacePort,
} from './write-shapes'

// The claims of `UC-KNOW-30` (WP-39.6, D11): "The feedback rounds need a cap. The harness holds the
// draft and counts the rounds, so the cap belongs to the harness and not to the agent. At the cap the
// draft goes to the user with a flag." (know-knowledge-and-context-architecture.md:851-858).
//
// Both scenarios run through the REAL `WriteGateService` and the REAL `InMemoryDraftStore`, so the
// counting, the flag and the refusal are the production behaviour rather than a restatement of it.
// What is faked is only what the chain talks to: the workspace, the reviewer, the writer and the
// corpus reader. The writer is faked because it is the assertion of the second scenario, and a fake
// that records its calls is the only way to say "no page was written" about a writer at all.
//
// The cap in the fixture is two rather than the configured default of ten
// (`DEFAULT_FEEDBACK_CAP`, `write-shapes.ts`), because the number is configuration and the behaviour
// is not: `KB_WRITE_FEEDBACK_CAP` sets it per deployment, so a claim that spent ten rounds would
// assert the default and prove nothing extra about the exit.

const WIKI = 'general-wiki'
const BASE = '9f1c0d4e2b6a8c7d5e3f1a0b9c8d7e6f5a4b3c2d'
// The party that opens the chain over the workbench interface, which is not the deciding person
// (`UC-KNOW-29`, :833-835).
const AGENT = 'documentation-agent'
// The deciding person: a second party, so the confirmation the second scenario carries is a real one.
const PERSON = 'malte'
const SECRET = 'the-wiki-write-secret'
// A fixed clock, so nothing in these claims depends on wall time.
const NOW = 1_770_000_000_000
const CAP = 2

// An L5 page that passes all three mechanical checks: it owes a code-path record and carries one, it
// declares no half of a copy state, and the corpus it is compared against is empty. That is
// deliberate for both claims: the refusal in the second one has to be the CAP, and a draft carrying a
// mechanical finding would be refused for the finding instead (`write-gate.ts` orders the cap first,
// so the two are only distinguishable when there is no finding to confuse them with).
const PAGE = 'notes/retro.md'

const lineFor = (round: number): string =>
  `the retro notes record what round ${round} of the feedback asked for`

const contentFor = (round: number): string =>
  [
    '---',
    'code-paths:',
    "  - 'ai-workbench:backend/src/core/kb/**'",
    '---',
    '# Retro',
    '',
    lineFor(round),
    '',
  ].join('\n')

// Addition only, because a removed line forces the draft whatever else the diff says
// (`forced-class.ts`), and the hunk counts have to match the body exactly or `parseUnifiedDiff`
// refuses the patch. One line per round, so every round yields a DIFFERENT patch and therefore a
// different draft id: the id is the hash over `(wiki, base, patch)` (`write-shapes.ts`'s `Draft`),
// and a repeated patch would be the same draft put twice rather than the chain of drafts the cap
// counts.
const patchFor = (round: number): string =>
  [
    `diff --git a/${PAGE} b/${PAGE}`,
    `index 1111111..${String(round + 2).repeat(7)} 100644`,
    `--- a/${PAGE}`,
    `+++ b/${PAGE}`,
    '@@ -1,1 +1,2 @@',
    ' # Retro',
    `+${lineFor(round)}`,
    '',
  ].join('\n')

const materialFor = (round: number): WorkspaceMaterial => ({
  wiki: WIKI,
  base: BASE,
  patch: patchFor(round),
  pages: [{ path: PAGE, content: contentFor(round) }],
})

// The workspace the chain works in. `material()` reads through a supplier, so a feedback round can
// change what the same workspace hands over, which is what plan 5.1 means by feedback continuing in
// the same workspace: one clone per chain, and the next draft is the diff that tree now yields.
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
  material: WorkspaceMaterial = materialFor(0)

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

// Approves, and records which drafts it was shown. The second claim asserts that the AUTHORIZE
// call adds nothing to that list: a capped draft must not spend a review, which is the corpus's own
// order of judgements ("A check that code can run never goes to an agent", :808-811) applied to the
// exit the cap uses.
//
// The list is not empty by the time that claim runs, and since 2026-09-10 it cannot be: the review
// runs when a draft is PRODUCED, so every draft the rounds below produce has spent one. What the
// cap saves is the reviews the drafts that were never produced would have cost, and the model call
// the authorize call would otherwise make.
class FakeDocReview implements DocReviewPort {
  readonly reviewed: string[] = []
  verdict: ReviewVerdict = { kind: 'approved' }

  async review({ draft }: DocReviewRequest): Promise<ReviewVerdict> {
    this.reviewed.push(draft.id)
    return this.verdict
  }
}

// It would write happily if it were ever called, which is the point: "the harness writes no page from
// that draft" is a statement about the WRITER and not about a return value, so the fake has to be one
// that would have succeeded.
class FakeWikiWriter implements WikiWriterPort {
  readonly requests: WikiWriteRequest[] = []

  async write(request: WikiWriteRequest): Promise<WikiWriteOutcome> {
    this.requests.push(request)
    return { kind: 'written', commit: 'c0ffee1', grantId: 'receipt-1' }
  }
}

// Nothing stored, so the duplicate check of `UC-KNOW-28` finds nothing and these claims are about the
// cap alone. Honest rather than convenient: no source reader ingests a wiki yet, so an empty corpus is
// also what a real deployment answers today (`write-corpus.ts`).
class EmptyWriteCorpus implements WriteCorpusPort {
  async pages(): Promise<CorpusPage[]> {
    return []
  }

  async page(): Promise<CorpusPage | undefined> {
    return undefined
  }
}

interface Harness {
  service: WriteGateService
  drafts: InMemoryDraftStore
  workspaces: FakeWorkspacePort
  review: FakeDocReview
  writer: FakeWikiWriter
}

function harness(): Harness {
  const drafts = new InMemoryDraftStore({ cap: CAP })
  const workspaces = new FakeWorkspacePort()
  const review = new FakeDocReview()
  const writer = new FakeWikiWriter()
  const service = new WriteGateService(
    drafts,
    workspaces,
    review,
    writer,
    new EmptyWriteCorpus(),
    new AuditStore(),
    { grantSecret: SECRET, now: () => NOW },
  )
  return { service, drafts, workspaces, review, writer }
}

/**
 * Spends exactly `CAP` rounds and then sends one more piece of feedback, which is the "When the
 * caller sends more feedback" of the scenario.
 *
 * Every round hands the same workspace a new line, so each round produces a new draft with a new id.
 * That is not fixture decoration: a round CREATES a draft, so a per-draft counter would sit at one
 * forever and never reach the cap (plan decision 4), and a helper that fed the same patch back would
 * hide exactly that.
 */
async function driveToCap(
  h: Harness,
): Promise<{ chain: string; last: Draft; outcome: FeedbackOutcome }> {
  const { chain } = await h.service.openChain({ wiki: WIKI, actor: AGENT })
  // The FIRST draft of a chain is free, and every later one spends a round whichever route asks for
  // it: the harness holds the count, so a caller cannot start over by asking for a draft instead of
  // sending feedback (`write-shapes.ts`'s `DraftOutcome`, and the second claim below asserts it).
  const opened = await h.service.draft({ chain, actor: AGENT })
  if (opened.kind !== 'drafted') {
    throw new Error('the first draft of a chain is free, so the fixture is wrong')
  }
  let last = opened.draft
  for (let round = 1; round <= CAP; round += 1) {
    h.workspaces.material = materialFor(round)
    const outcome = await h.service.feedback({ chain, id: last.id, actor: AGENT })
    if (outcome.kind !== 'revised') {
      // Raised rather than asserted, because this is the fixture failing and not the claim: a chain
      // capped before its cap would make both claims below pass for the wrong reason.
      throw new Error(`round ${round} of ${CAP} was already capped, so the fixture is wrong`)
    }
    last = outcome.draft
  }
  return { chain, last, outcome: await h.service.feedback({ chain, id: last.id, actor: AGENT }) }
}

ucScenario(
  {
    uc: 'UC-KNOW-30',
    anchor: '35e417b0',
    scenario: 'The cap ends the rounds and flags the draft',
  },
  async () => {
    const h = harness()
    const { chain, last, outcome } = await driveToCap(h)

    // "Then the harness ends the rounds": the answer is the end of the rounds and not a revision, so
    // the caller cannot mistake the cap for one more turn of the loop.
    expect(outcome.kind).toBe('capped')
    const capped = outcome.kind === 'capped' ? outcome : undefined
    expect(capped?.cap).toBe(CAP)

    // "And the draft goes to the user": the draft handed back is the one the chain was actually
    // waiting on, not a fresh one the harness authored for the occasion.
    expect(capped?.draft.id).toBe(last.id)

    // "And the draft carries the flag that it reached the cap". On the DRAFT rather than only on
    // the response, because the draft is what waits for the user (`write-shapes.ts`'s
    // `Draft.capped`), and on the STORED draft too, or the flag would be a property of one answer
    // instead of of the thing.
    expect(capped?.draft.capped).toBe(true)
    expect((await h.drafts.get(chain, last.id))?.capped).toBe(true)

    // The count that reached the cap is the CHAIN'S. Each round produced its own draft with its own
    // id, and the rounds recorded on those drafts rise 0, 1, 2 across them: a counter held per draft
    // would read one on every single one of them and the cap would never be reached (plan decision
    // 4, `write-shapes.ts`'s `Draft.chain`).
    const history = await h.drafts.drafts(chain)
    expect(history.map((draft) => draft.rounds)).toEqual(
      Array.from({ length: CAP + 1 }, (_unused, index) => index),
    )
    expect(new Set(history.map((draft) => draft.id)).size).toBe(history.length)
    expect((await h.drafts.chain(chain))?.rounds).toBe(CAP)
    expect((await h.drafts.chain(chain))?.capped).toBe(true)

    // And the capped call itself added no draft: a new one here would be an extra round wearing the
    // name of the last permitted one.
    expect(history).toHaveLength(CAP + 1)

    // THE COUNT IS THE HARNESS'S, which is the half of this use-case that a per-route counter
    // defeats: "The harness holds the draft and counts the rounds, so the cap belongs to the harness
    // and not to the agent" (know-knowledge-and-context-architecture.md:857-858). While only
    // `feedback` spent a round, the same caller could revise this chain for ever by asking for a
    // draft instead, so the cap belonged to whichever route the caller chose. Asking for one now
    // reaches the SAME exit and produces nothing.
    const byDraft = await h.service.draft({ chain, actor: AGENT })
    expect(byDraft.kind).toBe('capped')
    expect(byDraft.kind === 'capped' ? byDraft.draft.id : '').toBe(last.id)
    expect(await h.drafts.drafts(chain)).toHaveLength(CAP + 1)
  },
)

ucScenario(
  { uc: 'UC-KNOW-30', anchor: '5ab0793a', scenario: 'A capped draft is not written' },
  async () => {
    const h = harness()
    const { chain, last, outcome } = await driveToCap(h)
    expect(outcome.kind).toBe('capped')
    // Every review the rounds above spent, snapshotted before the authorize call so the assertion
    // below is about what THAT call costs.
    const askedWhileDrafting = [...h.review.reviewed]

    // The confirmation is a REAL one: the deciding person calls authorize under their own identity
    // and is not the party that opened the chain, so `judgeConfirmation` accepts it
    // (`UC-KNOW-29`, :833-835). That is the sharper version of the scenario: even a draft nobody
    // could fault for a missing human confirmation is not written once the rounds have ended.
    const authorized = await h.service.authorize({
      chain,
      id: last.id,
      actor: PERSON,
      confirmedBy: PERSON,
    })

    // "Then the harness writes no page from that draft." The refusal names the cap and carries the
    // rounds spent, which is the number the user is owed an explanation about.
    expect(authorized).toEqual({ kind: 'refused', refusal: { kind: 'cap-reached', rounds: CAP } })

    // The assertion that actually says "writes no page": the writer was never called. A refusal in
    // the return value would be worth nothing if the page had already gone out.
    expect(h.writer.requests).toEqual([])

    // Nor did the capped draft spend a review on its way to that refusal. The cap is the first
    // reason the gate stops at (`write-gate.ts`), so the request that has ended costs no further
    // model call: the list is exactly what producing the drafts already spent.
    expect(h.review.reviewed).toEqual(askedWhileDrafting)

    // "And the flagged draft waits for the user": it is still in the store under its own id, still
    // flagged. The cap ends the write path and does not end the draft, which is what leaves
    // `UC-KNOW-10`'s expiry the only thing that ever removes it (plan decision 4).
    expect(await h.drafts.get(chain, last.id)).toMatchObject({ id: last.id, capped: true })
  },
)
