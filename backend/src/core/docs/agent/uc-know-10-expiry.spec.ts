import { ucScenario } from '../../testing/uc-scenario'
import { AuditStore } from '../../audit/audit.store'
import { InMemoryDraftStore } from '../../kb/write/draft-store'
import { WriteCorpusPort } from '../../kb/write/write-corpus'
import { WriteGateService } from '../../kb/write/write-gate.service'
import type {
  CorpusPage,
  DocReviewPort,
  ReviewVerdict,
  WikiWriteOutcome,
  WikiWriterPort,
  WorkspaceMaterial,
  WriteWorkspace,
  WriteWorkspacePort,
} from '../../kb/write/write-shapes'
import { InMemoryAbandonNotices } from './abandon-notice'
import { sweepRuns, type ChainDisposalPort } from './draft-lifecycle'
import { InMemoryRunStore } from './run-store'

const PERSON = 'malte'
// The chain's opener on the page lane is the service actor, not the person: the person stays free
// to be the second party who confirms (`chainOpenerFor`).
const OPENER = 'documentation-agent'
const WIKI = 'general-wiki'
const T0 = 1_770_000_000_000
const HOUR = 60 * 60 * 1000

// The workspace the chain works in, which `WriteGateService.dispose` tears down before it closes the
// record. It records its own disposal, so the claim can say that the fetch-only clone went with the
// chain rather than only that a record disappeared.
class FakeWorkspacePort implements WriteWorkspacePort {
  readonly disposed: string[] = []

  async open(wiki: string, chain: string): Promise<WriteWorkspace> {
    const disposed = this.disposed
    return {
      chain,
      wiki,
      base: 'base-commit',
      root: `/workspaces/${chain}`,
      async material(): Promise<WorkspaceMaterial> {
        return { wiki, base: 'base-commit', patch: '', pages: [] }
      },
      async refresh(): Promise<{ head: string }> {
        return { head: 'base-commit' }
      },
      async dispose(): Promise<void> {
        disposed.push(chain)
      },
    }
  }
}

// Neither is reached on the disposal path, and both would have succeeded if they were: a gate that
// refused everything could pass this claim for the wrong reason.
const review: DocReviewPort = {
  async review(): Promise<ReviewVerdict> {
    return { kind: 'approved' }
  },
}

const writer: WikiWriterPort = {
  async write(): Promise<WikiWriteOutcome> {
    return { kind: 'written', commit: 'c0ffee1', grantId: 'receipt-1' }
  },
}

// Nothing ingested, which is also what a real deployment answers today (`write-corpus.ts`).
const corpus: WriteCorpusPort = {
  async pages(): Promise<CorpusPage[]> {
    return []
  },
  async page(): Promise<CorpusPage | undefined> {
    return undefined
  },
}

ucScenario(
  {
    uc: 'UC-KNOW-10',
    // Read from `npx ts-node src/harness/uc-runner/cli.ts --package WP-40.5 --stubs`. Re-read it
    // there if the scenario line is ever edited; a hand-written anchor is what the gate reports as
    // `DRIFT`.
    anchor: '52cf73ba',
    scenario: 'A draft that nobody authorizes says so',
  },
  async () => {
    // The REAL draft store behind the REAL gate, so "the knowledge base holds no record of the
    // change" is asserted against the thing that would have held the record, and the emptying is
    // `WriteGateService.dispose`'s doing rather than a line this test wrote into its own fake.
    const drafts = new InMemoryDraftStore({ newChainId: () => 'chain-1' })
    const workspaces = new FakeWorkspacePort()
    const gate = new WriteGateService(
      drafts,
      workspaces,
      review,
      writer,
      corpus,
      new AuditStore(),
      {
        now: () => T0,
      },
    )
    const chain = await gate.openChain({ wiki: WIKI, actor: OPENER })

    const runs = new InMemoryRunStore({ now: () => T0, newRunId: () => 'run-1' })
    const record = await runs.openRun({
      caller: 'page',
      requestedBy: PERSON,
      openedBy: OPENER,
      wiki: WIKI,
      userPrompt: 'document the deploy step',
    })
    await runs.holdDraft(record.run, { chain: chain.chain, id: 'draft-1' })

    // The name the sweep has to use comes from the chain itself. `WriteGateService.dispose` refuses
    // anybody but the opener, so a sweep under any other name would leave the chain standing while
    // reporting that it ended.
    expect((await drafts.chain(chain.chain))?.openedBy).toBe(OPENER)

    const disposals: { chain: string; actor: string }[] = []
    const chains: ChainDisposalPort = {
      async dispose(input) {
        disposals.push(input)
        await gate.dispose(input)
      },
    }

    const notices = new InMemoryAbandonNotices({ now: () => T0 + 25 * HOUR })
    const outcome = await sweepRuns({ runs, chains, notices, now: () => T0 + 25 * HOUR })

    // "When the harness ends the life of that draft": the chain is disposed under the recorded
    // opener, and the gate is what ends it.
    expect(disposals).toEqual([{ chain: chain.chain, actor: OPENER }])
    // "And the knowledge base holds no record of the change". The workspace goes with it, which is
    // the fetch-only clone the abandoned run would otherwise keep.
    expect(await drafts.chain(chain.chain)).toBeUndefined()
    expect(workspaces.disposed).toEqual([chain.chain])
    expect(await runs.run(record.run)).toBeUndefined()

    // "Then the harness reports the end of the draft to a person". Read back out of the person's
    // INBOX and not off a spy on the write: a report nobody can retrieve is an audit row, and the
    // scenario asks for a report to a person.
    expect(await notices.inboxOf(PERSON)).toEqual([
      {
        run: record.run,
        username: PERSON,
        wiki: WIKI,
        reason: 'draft-unauthorized',
        userPrompt: 'document the deploy step',
        chain: chain.chain,
        draft: 'draft-1',
        at: new Date(T0 + 25 * HOUR).toISOString(),
      },
    ])
    expect(outcome.failed).toEqual([])
  },
)
