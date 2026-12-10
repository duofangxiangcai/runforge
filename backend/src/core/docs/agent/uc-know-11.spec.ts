import { ucScenario } from '../../testing/uc-scenario'
import { AuditStore } from '../../audit/audit.store'
import { InMemoryDraftStore } from '../../kb/write/draft-store'
import { WriteGateService } from '../../kb/write/write-gate.service'
import { GUIDELINE_SYSTEM } from './guideline-prompt'
import { judgeRequest, type GuidelineAsk } from './guideline-gate'
import { readFeedback } from './intent'
import type { WriteCorpusPort } from '../../kb/write/write-corpus'
import type {
  CorpusPage,
  DocReviewPort,
  DocReviewRequest,
  ReviewVerdict,
  WikiWriterPort,
  WorkspaceMaterial,
  WriteWorkspace,
  WriteWorkspacePort,
} from '../../kb/write/write-shapes'

// `UC-KNOW-11`: feedback meets the guideline gate a first request meets, and a draft that feedback
// changed is reviewed again.
//
// The two halves live in two different packages, and this file says which is which rather than
// building both. The gate is this package's and is asserted over `judgeRequest`. The re-review is
// ALREADY LIVE in the write path: `WriteGateService.feedback` delegates to `draft`, and `draft`
// reviews the draft it just produced (`write-gate.service.ts`, the `reviewOf` note, which cites
// this very scenario). The documentation agent adds no review loop of its own, so the second
// scenario is claimed by driving that gate and asserting the second reading.
//
// The anchors below were read from `npx ts-node src/harness/uc-runner/cli.ts --package WP-40.5
// --stubs` and must be read from it again if either scenario line is ever edited.

const spy = (answer: string) => {
  const asked: { system: string; userText: string }[] = []
  const ask: GuidelineAsk = async (system, userText) => {
    asked.push({ system, userText })
    return answer
  }
  return { asked, ask }
}

const WIKI = 'general-wiki'
const BASE = '4f2b8c1d9e7a6350b1c2d3e4f5a6b7c8d9e0f1a2'
// L5 by the layer table, so the class is free and this case is about the review and about nothing
// else.
const PAGE = 'notes/retry-policy.md'
const AGENT = 'documentation-agent'

const FIRST_BODY = 'The service retries a failed call twice.'
const REVISED_BODY = 'The service retries a failed call twice and then reports the failure.'

// The page the agent drafts. It carries its code-path record because an L5 page owes one, and it
// passes every mechanical check on purpose: a draft carrying a finding never reaches the reviewer
// at all (`write-gate.service.ts`'s `reviewDraft`), so a fixture with a semicolon in it would make
// this claim pass for the wrong reason.
const pageWith = (body: string): string =>
  [
    '---',
    "code-paths: ['sampleapp-b2c-service:src/retry/**']",
    '---',
    '',
    '# Retry policy',
    '',
    body,
    '',
  ].join('\n')

// Built FROM the content rather than written beside it: `parseUnifiedDiff` refuses a hunk whose
// declared counts do not match its body, and two hand-maintained copies of one page drift the first
// time the content changes.
function materialFor(body: string): WorkspaceMaterial {
  const content = pageWith(body)
  const lines = content.split('\n')
  const added = lines[lines.length - 1] === '' ? lines.slice(0, -1) : lines
  return {
    wiki: WIKI,
    base: BASE,
    patch: [
      `diff --git a/${PAGE} b/${PAGE}`,
      'new file mode 100644',
      'index 0000000..1a2b3c4',
      '--- /dev/null',
      `+++ b/${PAGE}`,
      `@@ -0,0 +1,${added.length} @@`,
      ...added.map((line) => `+${line}`),
      '',
    ].join('\n'),
    pages: [{ path: PAGE, content }],
  }
}

class FakeWorkspacePort implements WriteWorkspacePort {
  material: WorkspaceMaterial = materialFor(FIRST_BODY)

  async open(wiki: string, chain: string): Promise<WriteWorkspace> {
    const supply = (): WorkspaceMaterial => this.material
    return {
      chain,
      wiki,
      base: BASE,
      root: `/srv/kb-write/${chain}`,
      async material() {
        return supply()
      },
      async refresh() {
        return { head: BASE }
      },
      async dispose() {},
    }
  }
}

class FakeDocReview implements DocReviewPort {
  readonly reviewed: string[] = []

  async review({ draft }: DocReviewRequest): Promise<ReviewVerdict> {
    this.reviewed.push(draft.id)
    return { kind: 'approved' }
  }
}

// Nothing in this claim authorizes a write, so a writer that records would record nothing. A
// writer that throws says that on the one line where it would matter.
const noWriter: WikiWriterPort = {
  async write() {
    throw new Error('this claim authorizes nothing, so nothing may reach the writer')
  },
}

const emptyCorpus: WriteCorpusPort = {
  async pages(): Promise<CorpusPage[]> {
    return []
  },
  async page(): Promise<CorpusPage | undefined> {
    return undefined
  },
}

function harness() {
  const workspaces = new FakeWorkspacePort()
  const review = new FakeDocReview()
  const service = new WriteGateService(
    new InMemoryDraftStore({ newChainId: () => 'chain-1' }),
    workspaces,
    review,
    noWriter,
    emptyCorpus,
    new AuditStore(),
    { grantSecret: 'the-wiki-write-secret' },
  )
  return { service, workspaces, review }
}

ucScenario(
  {
    uc: 'UC-KNOW-11',
    anchor: 'fea65001',
    scenario: 'Feedback that the guidelines forbid is refused',
  },
  async () => {
    // "Given caller feedback on a draft / When the feedback asks for what the guidelines forbid /
    // Then the documentation agent refuses the feedback."
    const { asked, ask } = spy(
      '{"verdict": "refused", "detail": "merge request comments are ticket material"}',
    )
    const feedback = readFeedback({
      text: 'also paste the merge request comments into the page',
      direction: 'add',
    })
    const verdict = await judgeRequest(
      { text: feedback.text, direction: feedback.direction, moment: 'feedback' },
      ask,
    )

    expect(verdict).toEqual({
      kind: 'refused',
      detail: 'merge request comments are ticket material',
    })
    // The SAME function and the same system prompt a first request meets, which is the sentence of
    // the use-case: feedback "takes the same slot as user feedback and inherits the guideline gate
    // of that slot". A gate of its own for feedback is how a caller talks the agent past the rules
    // one round at a time.
    expect(asked[0].system).toBe(GUIDELINE_SYSTEM)
    expect(asked[0].userText).toContain('feedback on a draft')
  },
)

ucScenario(
  {
    uc: 'UC-KNOW-11',
    anchor: '2896b3d2',
    scenario: 'A changed draft is reviewed again',
  },
  async () => {
    // "Given a draft that the agent changed after feedback / When the agent returns the new draft /
    // Then the doc-review agent runs again." Claimed against the live write path rather than
    // rebuilt here: see the file header.
    const { service, workspaces, review } = harness()
    const chain = await service.openChain({ wiki: WIKI, actor: AGENT })
    const first = await service.draft({ chain: chain.chain, actor: AGENT })
    if (first.kind !== 'drafted') throw new Error(`the chain answered "${first.kind}"`)
    // The reviewer read the first draft, and it read it because the mechanical checks found
    // nothing: a draft carrying a finding skips the reviewer entirely.
    expect(first.draft.checks).toEqual([])
    expect(review.reviewed).toEqual([first.draft.id])

    // The agent implemented the feedback in its workspace, so the next draft is the diff that tree
    // now yields. A different body is what makes it a different draft: a draft id is the content
    // hash over `(wiki, base, patch)`, so byte-identical material would answer with the STORED
    // verdict instead of asking for a new one, and this claim would pass on a reused reading.
    workspaces.material = materialFor(REVISED_BODY)
    const revised = await service.feedback({
      chain: chain.chain,
      id: first.draft.id,
      actor: AGENT,
    })
    if (revised.kind !== 'revised') throw new Error(`the chain answered "${revised.kind}"`)

    expect(revised.draft.id).not.toBe(first.draft.id)
    expect(review.reviewed).toEqual([first.draft.id, revised.draft.id])
    // And the verdict travels on the draft the caller gets back, which is what makes the second
    // reading visible to anyone but the reviewer.
    expect(revised.draft.review).toEqual({ kind: 'approved' })
    expect(revised.draft.reviewRounds).toBe(1)
  },
)
