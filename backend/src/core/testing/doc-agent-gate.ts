import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { toPosixPath } from '../util/posix-path'
import { AuditStore } from '../audit/audit.store'
import { CHANGE_SET_SYSTEM } from '../docs/agent/change-set-prompt'
import { DocAgentService } from '../docs/agent/doc-agent.service'
import { GUIDELINE_SYSTEM } from '../docs/agent/guideline-prompt'
import { INTENT_SYSTEM } from '../docs/agent/intent-prompt'
import { DEFAULT_MODEL_IDLE_MS, DEFAULT_MODEL_TIMEOUT_MS } from '../docs/agent/doc-agent.options'
import { RELEVANCE_SYSTEM } from '../docs/agent/relevance-prompt'
import { InMemoryRunStore } from '../docs/agent/run-store'
import { SYSTEMS_SYSTEM } from '../docs/agent/topic-prompt'
import { NodeWorkspaceFiles } from '../docs/agent/workspace-files'
import { sameTitle } from '../kb/kb-shape'
import { InMemoryDraftStore } from '../kb/write/draft-store'
import { DEFAULT_LAYER_RULES, GENERAL_WIKI, layerOf } from '../kb/write/layer'
import { WriteGateService } from '../kb/write/write-gate.service'
import type { AbandonNoticePort } from '../docs/agent/abandon-notice'
import type { DocAgentCaller, DocAgentOutcome } from '../docs/agent/agent-shapes'
import type { CodeAnalysisPort } from '../docs/agent/code-analysis.port'
import type { KbReadService } from '../kb/kb-read.service'
import type { WriteCorpusPort } from '../kb/write/write-corpus'
import type { TextGenerationService } from '../textgen/textgen.service'
import type {
  CorpusPage,
  DocReviewPort,
  DocReviewRequest,
  DraftPage,
  ReviewVerdict,
  WikiWriteOutcome,
  WikiWriteRequest,
  WikiWriterPort,
  WorkspaceMaterial,
  WriteWorkspace,
  WriteWorkspacePort,
} from '../kb/write/write-shapes'
import { tempDir } from './temp-dir'

// The gate the service-level claims of `WP-40.5` run against. It is the REAL `WriteGateService` with
// the four ports faked, not a bag of `jest.fn`s, and that is the whole point of the file: what
// `UC-KNOW-8` asserts is that both front ends reach one gate and that the reviewer runs on the
// draft, and a stand-in that recorded a call without producing a draft would answer both questions
// by construction. Here the forced class comes out of the real `classifyDraft` over the real layer
// table, the reviewer is really asked because `reviewDraft` asks it, and a request that never staged
// a page fails with `EmptyDraftError` instead of passing quietly.
//
// The workspace is a real temporary directory, because that is the channel: the agent writes the
// pages it authors into the chain's root and the gate diffs what it finds there. Nothing else here
// touches the network, a wiki, a model or a database.
//
// The fixtures at the bottom are here rather than in one of the two claim files for the same reason:
// `uc-know-8.spec.ts` and `uc-know-10.spec.ts` have to run against ONE corpus and one construction
// of the service, and a second copy of either would let the two claims drift into two agents.

const BASE = '4f2b8c1d9e7a6350b1c2d3e4f5a6b7c8d9e0f1a2'
const GRANT_SECRET = 'a-grant-secret-long-enough-to-sign-with'

export class RecordingDocReview implements DocReviewPort {
  readonly requests: DocReviewRequest[] = []
  verdict: ReviewVerdict = { kind: 'approved' }

  async review(request: DocReviewRequest): Promise<ReviewVerdict> {
    this.requests.push(request)
    return this.verdict
  }
}

export class RecordingWikiWriter implements WikiWriterPort {
  readonly requests: WikiWriteRequest[] = []

  async write(request: WikiWriteRequest): Promise<WikiWriteOutcome> {
    this.requests.push(request)
    return { kind: 'written', commit: 'a1b2c3d', grantId: 'receipt-1' }
  }
}

class TempWorkspace implements WriteWorkspace {
  readonly base = BASE
  // What the clone held when it was opened. The diff is taken against THIS, so a page the agent
  // never touched produces no section and a page it appended to produces exactly its new lines.
  private readonly cloned: Map<string, string>

  constructor(
    readonly chain: string,
    readonly wiki: string,
    readonly root: string,
    seed: CorpusPage[],
  ) {
    this.cloned = new Map(seed.map((page) => [page.path, page.content]))
    for (const page of seed) writeInto(this.root, page.path, page.content)
  }

  async material(): Promise<WorkspaceMaterial> {
    const tree = treeOf(this.root)
    // The pages the PATCH touches, never the whole tree. That is what the real `GitWorkspace` hands
    // over (its `pagesOf` reads its list out of `parseUnifiedDiff`), and `assembleDraft` refuses
    // material carrying a page the diff does not mention, because the class decision reads the diff
    // and that page would reach the wiki unclassified (`draft.ts`'s
    // `assertMaterialDescribesItself`). The whole tree here would fail every case on the untouched
    // seed pages rather than on anything the claim is about.
    const pages = tree.filter((page) => this.cloned.get(page.path) !== page.content)
    return { wiki: this.wiki, base: this.base, patch: patchOf(this.cloned, tree), pages }
  }

  async refresh(): Promise<{ head: string }> {
    return { head: this.base }
  }

  async dispose(): Promise<void> {
    this.removeTree()
  }

  removeTree(): void {}
}

class TempWorkspacePort implements WriteWorkspacePort {
  readonly opened: TempWorkspace[] = []

  constructor(private readonly corpus: CorpusPage[]) {}

  async open(wiki: string, chain: string): Promise<WriteWorkspace> {
    const root = tempDir('doc-agent-')
    // Seeded with the pages of THAT wiki only, which is what a clone of one wiki holds. A chain is
    // bound to one wiki, so a workspace that held two would let a draft span two sources.
    const workspace = new TempWorkspace(
      chain,
      wiki,
      root,
      this.corpus.filter((p) => p.wiki === wiki),
    )
    this.opened.push(workspace)
    return workspace
  }

  disposeAll(): void {
    for (const workspace of this.opened) workspace.removeTree()
  }
}

export interface DocAgentGateSpy {
  gate: WriteGateService
  review: RecordingDocReview
  writer: RecordingWikiWriter
  workspaces: TempWorkspacePort
  audit: AuditStore
  dispose(): void
}

export function docAgentGateSpy(corpus: CorpusPage[] = []): DocAgentGateSpy {
  const audit = new AuditStore()
  const review = new RecordingDocReview()
  const writer = new RecordingWikiWriter()
  const workspaces = new TempWorkspacePort(corpus)
  const pages: WriteCorpusPort = {
    pages: async () => corpus,
    page: async (wiki, path) => corpus.find((p) => p.wiki === wiki && p.path === path),
  }
  const gate = new WriteGateService(
    new InMemoryDraftStore(),
    workspaces,
    review,
    writer,
    pages,
    audit,
    {
      grantSecret: GRANT_SECRET,
      layerRules: DEFAULT_LAYER_RULES,
      generalWiki: GENERAL_WIKI,
    },
  )
  // Recorded WITH the real implementation behind them: `jest.spyOn` keeps the original, so the
  // arguments become observable without the gate becoming a mock. A `jest.fn` here would make every
  // assertion below a statement about the test's own return value.
  jest.spyOn(gate, 'openChain')
  jest.spyOn(gate, 'draft')
  jest.spyOn(gate, 'authorize')
  return { gate, review, writer, workspaces, audit, dispose: () => workspaces.disposeAll() }
}

// A corpus page whose layer comes from the REAL table rather than from the fixture author. That is
// what makes an assertion about the forced class an assertion about `layer.ts` and not about a
// literal somebody typed next to the content.
export function corpusPage(wiki: string, path: string, content: string): CorpusPage {
  return { wiki, path, layer: layerOf(wiki, path, DEFAULT_LAYER_RULES), content }
}

export const PROJECT_WIKI = 'ai-workbench'
export const PERSON = 'malte'
export const MCP_SERVICE = 'mcp-service'
export const SUPPLIED = 'The retry fires twice and then gives up.'

// The code-path record L2, L3 and L5 owe (`checks/code-path-record.ts`), and the reason every page
// below that owes one carries it: a draft with a mechanical finding on it never reaches the reviewer
// at all (`write-gate.service.ts`'s `reviewDraft` returns before asking), so a fixture without the
// record would make "the doc-review agent runs on the draft" false for a reason that has nothing to
// do with either lane. L1 owes none and gets none, because the exemption is part of what the table
// of the third scenario crosses.
const CODE_PATHS = ['---', `code-paths: ['${PROJECT_WIKI}:backend/src/core/**']`, '---', ''].join(
  '\n',
)

// One page per layer, so the table in `uc-know-8.spec.ts` crosses a real layer decision with both
// callers. The layer on each is the real table's answer, not a literal: `memory.md` in the general
// wiki is L1, the same filename in a project wiki is L2, `guidelines/` is L3 in either, and
// everything else is L5.
export const DOC_AGENT_CORPUS: CorpusPage[] = [
  corpusPage(GENERAL_WIKI, 'memory.md', '# Global memory\n\nThe house rules live here.\n'),
  corpusPage(
    PROJECT_WIKI,
    'memory.md',
    `${CODE_PATHS}# Project memory\n\nThe workbench notes live here.\n`,
  ),
  corpusPage(
    PROJECT_WIKI,
    'guidelines/node.md',
    `${CODE_PATHS}# Node\n\nThe node rules live here.\n`,
  ),
  corpusPage(
    PROJECT_WIKI,
    'notes/retry.md',
    `${CODE_PATHS}# Retry\n\nThe retry notes live here.\n`,
  ),
]

export const pageOf = (wiki: string, path: string): CorpusPage =>
  DOC_AGENT_CORPUS.find((page) => page.wiki === wiki && page.path === path)!

// The knowledge base as the agent reads it: one hit that resolves to one page. The `wiki:` document
// id is a fixture and known to be one. No `wiki:` document exists in the store today, so the mapping
// from a document id to a `(wiki, path)` pair is exercised here and nowhere against real data.
function kbFor(page: CorpusPage): KbReadService {
  const id = `wiki:${page.wiki}/${page.path}`
  return {
    searchKb: async () => ({
      query: 'retry',
      asOf: '2026-09-11T00:00:00.000Z',
      indexVersion: 1,
      reranked: false,
      hits: [
        {
          title: page.path,
          source: 'gitlab',
          score: 0.9,
          citation: `${id}#retry`,
          snippet: page.content.slice(0, 80),
          via: {
            source: 'gitlab',
            documentId: id,
            anchor: 'retry',
            url: 'https://example.invalid',
          },
        },
      ],
    }),
    getDocument: async () => ({
      id,
      source: 'gitlab',
      contentType: 'markdown',
      sourceLang: 'en',
      title: sameTitle(page.path),
      body: { en: page.content },
      translations: { en: 'authoritative' },
      url: 'https://example.invalid',
      lastModified: '2026-09-11T00:00:00.000Z',
      asOf: '2026-09-11T00:00:00.000Z',
    }),
  } as unknown as KbReadService
}

// The collaborators no case here may reach. They THROW rather than answering something harmless:
// every claim in these two files is about the write path, and a case that silently started asking a
// model or reading a repository would be proving something else.
const noAnswers = {
  generate: () => {
    throw new Error('no case here asks the agent a question')
  },
}
const noCodeAnalysis: CodeAnalysisPort = {
  analyze: async () => {
    throw new Error('no case here analyzes code')
  },
}
// The model IS asked on this lane, twice, and a fake that throws would fail every claim in both
// files before the gate is ever reached: `request` reads the intent first, and the change set is the
// only thing that stages a page. So the fake answers by SYSTEM PROMPT and throws on anything else,
// which keeps an unplanned model call loud without making the lane unreachable.
const modelFor = (page: CorpusPage, supplied: string) => ({
  workspaceAvailable: () => false,
  generate: async (system: string): Promise<string> => {
    if (system === INTENT_SYSTEM) {
      return '{"kind":"change","adds":true,"removes":false,"verdict":"too-thin"}'
    }
    if (system === GUIDELINE_SYSTEM) return '{"verdict": "allowed"}'
    // The one page `kbFor` offers really is about the topic in every case here, which is what these
    // claims assume when they route on `too-thin`: the user is asking for MORE about a page that
    // exists. So the judgement keeps it, and the id has to be the one the fixture search answered.
    if (system === RELEVANCE_SYSTEM) {
      return JSON.stringify({
        documents: [`wiki:${page.wiki}/${page.path}`],
        summary: 'The page already covers this topic.',
      })
    }
    if (system === SYSTEMS_SYSTEM) {
      return JSON.stringify({ systems: [{ system: page.wiki, why: 'the only candidate' }] })
    }
    if (system === CHANGE_SET_SYSTEM) {
      return JSON.stringify({
        pieces: [{ kind: 'write', path: page.path, content: `${page.content}${supplied}` }],
      })
    }
    throw new Error(`no case here asks a model with ${system.slice(0, 40)}`)
  },
})
const noNotices: AbandonNoticePort = {
  notify: async (notice) => ({ ...notice, at: '2026-09-11T00:00:00.000Z' }),
  inboxOf: async () => [],
}

// The one construction of the service in either claim file, with the dependencies in the order
// `doc-agent.service.ts` declares them (the constructor, not the contract's alphabetical injection
// list). A second construction would be a second agent, and the sentence both use-cases make is
// about there being one.
//
// The wiki comes off the options, which is the only thing that makes the four-layer table of
// `UC-KNOW-8`'s third scenario reachable: the service works in ONE wiki per instance, so a case
// about a project page needs an instance pointed at that project's wiki.
export function agentOn(
  spy: DocAgentGateSpy,
  page: CorpusPage,
  supplied = SUPPLIED,
): DocAgentService {
  let runs = 0
  return new DocAgentService(
    spy.gate,
    { pages: async () => DOC_AGENT_CORPUS, page: async (wiki, path) => pageOf(wiki, path) },
    kbFor(page),
    noAnswers as never,
    modelFor(page, supplied) as unknown as TextGenerationService,
    noCodeAnalysis,
    new InMemoryRunStore(),
    noNotices,
    new NodeWorkspaceFiles(),
    {
      wiki: page.wiki,
      runTtlMs: 60_000,
      modelTimeoutMs: DEFAULT_MODEL_TIMEOUT_MS,
      modelIdleMs: DEFAULT_MODEL_IDLE_MS,
      now: () => Date.parse('2026-09-11T00:00:00.000Z'),
      newRunId: () => `run-${++runs}`,
    },
  )
}

// An EXPANSION of an existing page, in every case in both files, and that is load-bearing: a
// removals-only draft carrying a user prompt is settled by the harness under `UC-DOCGL-3` and never
// reaches the reviewer at all, so a removal fixture would make "the doc-review agent runs on the
// draft" false for a reason that has nothing to do with the lane.
export async function expand(
  spy: DocAgentGateSpy,
  page: CorpusPage,
  caller: DocAgentCaller,
): Promise<DocAgentOutcome> {
  return agentOn(spy, page).request({
    caller,
    prompt: 'the retry documentation is too thin, add what it does on the second failure',
    verdict: 'too-thin',
    supplied: SUPPLIED,
  })
}

function writeInto(root: string, path: string, content: string): void {
  const file = join(root, ...path.split('/'))
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content, 'utf8')
}

function treeOf(root: string): DraftPage[] {
  return readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((entry) => entry.endsWith('.md'))
    .map((entry) => ({
      // `readdirSync` answers `guidelines\node.md` on the developer's Windows checkout, while every
      // path in this package is a wiki path with forward slashes.
      path: toPosixPath(entry),
      content: readFileSync(join(root, entry), 'utf8'),
    }))
    .sort((a, b) => a.path.localeCompare(b.path))
}

const linesOf = (content: string): string[] => {
  const lines = content.split('\n')
  // A trailing newline terminates the last line rather than starting another one, the same reading
  // `parseUnifiedDiff` takes of its own input.
  return lines[lines.length - 1] === '' ? lines.slice(0, -1) : lines
}

// The tree as a unified diff against the clone. New files and appends only, and anything else
// RAISES rather than being approximated: a wrong hunk count is refused by `parseUnifiedDiff` with a
// message about the patch, which would send a reader looking for a bug in the parser.
function patchOf(cloned: Map<string, string>, pages: DraftPage[]): string {
  const sections: string[] = []
  for (const page of pages) {
    const before = cloned.get(page.path)
    if (before === page.content) continue
    const old = before === undefined ? [] : linesOf(before)
    const now = linesOf(page.content)
    if (!old.every((line, index) => now[index] === line)) {
      throw new Error(
        `this workspace models new files and appends only, and ${page.path} changed above its end`,
      )
    }
    const added = now.slice(old.length).map((line) => `+${line}`)
    sections.push(
      `diff --git a/${page.path} b/${page.path}`,
      ...(old.length === 0
        ? [
            'new file mode 100644',
            'index 0000000..1a2b3c4',
            '--- /dev/null',
            `+++ b/${page.path}`,
            `@@ -0,0 +1,${added.length} @@`,
          ]
        : [
            'index 1111111..2222222 100644',
            `--- a/${page.path}`,
            `+++ b/${page.path}`,
            // The last line of the clone as context, so the hunk's declared counts are 1 on the old
            // side and 1 + the appended lines on the new one.
            `@@ -${old.length},1 +${old.length},${added.length + 1} @@`,
            ` ${old[old.length - 1]}`,
          ]),
      ...added,
    )
  }
  return sections.length === 0 ? '' : `${sections.join('\n')}\n`
}
