// The port shapes PKD plugins call (PortSet handles are bound by EXT.ports, STO read views and the
// ENG in-tx writer; PH hands a plugin only the ports its manifest names). Methods marked optional are
// capabilities the current EXT/STO ports do not offer yet; a plugin answers `port-unconfigured` when
// one is missing, never an empty value (PI-4).
import type { JsonValue } from '../../../visit/ph/sdk'
import type { PortRead } from '../../lib/plugin'

type Ctx = {
  correlation: Record<string, string | undefined>
  deadline?: string
  signal?: AbortSignal
}

export interface TicketFactsView {
  ref: string
  source: string
  title: string
  description: string
  status: string
  ticketType: string
  repo: string
  project: string
  creator: string
  assignees: string[]
  modifiedUtc: string
  attachments?: string[]
}
export interface TicketReadPort {
  readTicket(ref: string, ctx: Ctx): Promise<PortRead<TicketFactsView>>
  listIntake(
    source: 'erpnext' | 'jira' | 'internal',
    since: string,
    ctx: Ctx,
  ): Promise<PortRead<TicketFactsView[]>>
  // The deployment's configured ticket sources; intake reads each when the flow names no `source`.
  intakeSources?(): Array<'erpnext' | 'jira' | 'internal'>
  // Accepted advisor suggestions (K-053) and level-4 answers posted on the ticket (F-154).
  readAmendments?(
    ref: string,
    ctx: Ctx,
  ): Promise<PortRead<Array<{ text: string; acceptedBy: string; acceptedAt: string }>>>
  readClarificationAnswers?(
    ref: string,
    ctx: Ctx,
  ): Promise<PortRead<Array<{ questionId: string; answer: string; by: string; at: string }>>>
}

export interface WriteOutcomeView<T = unknown> {
  kind: 'applied' | 'version-mismatch' | 'refused' | 'failed' | 'unknown'
  value?: T
  externalVersion?: string
  current?: string
  verbatim?: string
  needsRebase?: boolean
  reason?: string
  evidence?: { error?: string; message?: string }
}
export interface WriteCtx extends Ctx {
  idempotencyKey: string
  expect?: string
  scope: { repositories: string[]; refPatterns: string[]; planId?: string }
}
export interface TicketWritePort {
  comment(ref: string, body: string, w: WriteCtx): Promise<WriteOutcomeView<{ commentId: string }>>
  confirm(
    op: { kind: 'comment'; ref: string },
    w: WriteCtx,
  ): Promise<PortRead<{ applied: boolean; value?: unknown }>>
}

export interface NotifyPortView {
  deliver(
    msg: { audience: string[]; subject: string; body: string; dedupeKey: string; link?: string },
    ctx: Ctx,
  ): Promise<
    | { kind: 'delivered' }
    | { kind: 'transient'; evidence: { error?: string } }
    | { kind: 'permanent'; reason: string; evidence: { error?: string } }
  >
}

export interface DiffFileView {
  path: string
  oldPath?: string
  status: 'added' | 'modified' | 'deleted' | 'renamed'
  added: number
  removed: number
  patch?: string
  content?: string // the file after the change, text files only
}
export interface CommitView {
  sha: string
  subject: string
  body: string
  trailers: Record<string, string>
}
export interface GitHostReadPort {
  readBranch(project: string, branch: string, ctx: Ctx): Promise<PortRead<{ headSha: string }>>
  readFile(
    project: string,
    ref: string,
    path: string,
    maxBytes: number,
    ctx: Ctx,
  ): Promise<PortRead<string>>
  compare?(
    project: string,
    from: string,
    to: string,
    ctx: Ctx,
  ): Promise<PortRead<{ base: string; head: string; files: DiffFileView[]; commits: CommitView[] }>>
  discoverRepoCandidates?(
    project: string,
    ticket: string,
    ctx: Ctx,
  ): Promise<PortRead<Array<{ repo: string; why: string }>>>
}
export interface GitHostWritePort {
  publishMr(
    req: {
      project: string
      sourceBranch: string
      targetBranch: string
      title: string
      description: string
      draft: boolean
      runId: string
      planId?: string
    },
    w: WriteCtx,
  ): Promise<WriteOutcomeView<{ project: string; iid: number }>>
  confirm(
    op: { kind: 'publishMr'; project: string; sourceBranch: string },
    w: WriteCtx,
  ): Promise<PortRead<{ applied: boolean; value?: unknown }>>
}

export interface PathPolicyView {
  sensitive: string[]
  ui: string[]
  protected: string[]
  ci: string[]
  ciTemplates?: Record<string, string> // path → template body an author-writable CI file may equal
  ciAllowedKeys?: string[]
  docClasses?: Record<string, 'L1' | 'L2' | 'L3' | 'L4' | 'L5'>
}
export interface ConfigRepoReadPort {
  readPathPolicy?(repo: string, ctx: Ctx): Promise<PortRead<PathPolicyView>>
}

export interface WikiReadPort {
  search(
    q: string,
    limit: number,
    ctx: Ctx,
  ): Promise<PortRead<Array<{ page: string; title: string; excerpt: string; score?: number }>>>
}

// STO ArtifactRead view (artifactReadView). `readBody` returns the compiled Artifact body.
export interface ArtifactReadPort {
  accepted(sel: { station: string; type: string }): Promise<
    | {
        kind: 'content'
        ref: { id: string; hash: string; size: number; path: string }
        inheritedFrom?: { runId: string }
        group?: string
      }
    | { kind: 'absent'; why: string }
    | { kind: 'failed'; reason: string; error: string }
  >
  readBody?(ref: { id: string; hash: string }): Promise<PortRead<JsonValue>>
}

export interface LedgerEntryView {
  ledger: string
  ownerStation: string
  key: string
  version: number
  state: 'open' | 'cleared' | 'promoted'
  payload: unknown
  runId: string | null
  ticketRef: string | null
  updatedAt: string
}
// STO ledgerReadView.
export interface LedgerReadPort {
  read(
    ledger: string,
    filter?: { key?: string; keys?: string[]; state?: string; runId?: string; ticketRef?: string },
  ): Promise<
    | { kind: 'content'; entries: LedgerEntryView[] }
    | { kind: 'failed'; reason: string; error: string }
  >
}
// ENG in-tx writer (CallerViews.ledgerWrite): the one shape is PH's (sdk LedgerWritePort).
export type { LedgerWritePort } from '../../../visit/ph/sdk'
