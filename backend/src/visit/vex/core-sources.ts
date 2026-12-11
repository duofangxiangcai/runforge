import { registerPlugin, type JsonValue, type SourcePlugin, type SourceResult } from '../ph'

// The core Sources VEX owns (PH §2.13). Pure plugins: they read the caller's `run.read` view, which
// VisitExecutor.runReadView() builds over VEX's own tables (journal, attempt) and ENG's plan rows.
//  - journal:        run.read.journal({ runId })                     → core.journal@1 { entries }
//  - last-failure:   run.read.lastFailure({ runId, entryKey, unit })  → core.last-failure@1 (K-051)
//  - prior-research: run.read.priorResearch({ runId, entryKey })      → core.prior-research@1 (K-052)
//  - peer-repo:      run.read.peerHeads({ runId, contract? })         → core.peer-heads@1 (K-050, K-350:
//                    with params.contract {station, type}, each peer's accepted copy of that Artifact)
type PortRead =
  | { kind: 'content'; value: JsonValue }
  | { kind: 'absent'; why: string }
  | { kind: 'failed'; reason: string; evidence?: { message?: string } }

export interface VexRunRead {
  journal(q: { runId: string }): Promise<PortRead>
  lastFailure(q: { runId: string; entryKey: string; unit: string | null }): Promise<PortRead>
  priorResearch(q: { runId: string; entryKey: string }): Promise<PortRead>
  peerHeads(q: {
    runId: string
    contract: { station: string; type: string } | null
  }): Promise<PortRead>
}

const OWNER = 'visit-executor'
const KIB = 1024
// K-052: 32 KiB is the declared size of prior-research, not a cut.
export const PRIOR_RESEARCH_MAX = 32 * KIB

function fromPort(r: PortRead, maxBytes: number): SourceResult {
  if (r.kind === 'absent') return { kind: 'absent', why: r.why }
  if (r.kind === 'failed') {
    const message = r.evidence?.message ?? r.reason
    return r.reason === 'core/plugin-host:port-unconfigured'
      ? { kind: 'failed', reason: 'port-unconfigured', detail: { message } }
      : { kind: 'failed', reason: 'port-transient', detail: { message } }
  }
  const bytes = Buffer.byteLength(JSON.stringify(r.value) ?? '')
  if (bytes > maxBytes) {
    return {
      kind: 'failed',
      reason: 'cut',
      detail: { message: `${bytes} bytes over ${maxBytes}` },
      cut: { what: 'whole value', keptBytes: 0, totalBytes: bytes },
    }
  }
  return { kind: 'content', value: r.value, bytes }
}

const runRead = (ports: Record<string, unknown>): VexRunRead => ports['run.read'] as VexRunRead

function source(
  id: string,
  describe: string,
  fact: string,
  schema: Record<string, unknown>,
  maxBytes: number,
  read: SourcePlugin['read'],
  paramsSchema: Record<string, unknown> = { type: 'object' },
): SourcePlugin {
  return registerPlugin({
    manifest: {
      id,
      slot: 'Source',
      contractMajor: 1,
      owner: OWNER,
      describe,
      failureReasons: [],
      paramsSchema,
      produces: { name: fact, origin: 'harness', schema },
      modes: ['preload', 'onDemand'],
      ports: ['run.read'],
      maxBytes,
    },
    read,
  } as SourcePlugin)
}

export const JOURNAL_SOURCE = source(
  'core/source/journal',
  "The Run's Journal: plan, progress, question, decision and note entries; failure entries only of Attempts visible to the next (K-030)",
  'core.journal@1',
  {
    type: 'object',
    required: ['entries'],
    properties: {
      entries: {
        type: 'array',
        items: {
          type: 'object',
          required: ['seq', 'kind', 'entryKey', 'body'],
          properties: {
            seq: { type: 'number' },
            kind: { type: 'string' },
            entryKey: { type: 'string' },
            attemptId: { type: ['string', 'null'] },
            body: {},
          },
        },
      },
    },
  },
  512 * KIB,
  async (req, ports) => fromPort(await runRead(ports).journal({ runId: req.run.id }), 512 * KIB),
)

export const LAST_FAILURE_SOURCE = source(
  'core/source/last-failure',
  "The previous round's open Findings and every earlier human send-back in full (K-051)",
  'core.last-failure@1',
  {
    type: 'object',
    required: ['findings', 'greenGates', 'humanSendbacks'],
    properties: {
      findings: { type: 'array' },
      greenGates: { type: 'array', items: { type: 'string' } },
      humanSendbacks: {
        type: 'array',
        items: {
          type: 'object',
          required: ['at', 'text'],
          properties: { at: { type: 'string' }, text: { type: 'string' } },
        },
      },
    },
  },
  256 * KIB,
  async (req, ports) => {
    if (!req.visit) return { kind: 'notApplicable' }
    const r = await runRead(ports).lastFailure({
      runId: req.run.id,
      entryKey: req.visit.entryKey,
      unit: req.unit,
    })
    return fromPort(r, 256 * KIB)
  },
)

export const PRIOR_RESEARCH_SOURCE = source(
  'core/source/prior-research',
  'Files read, searches and kb queries of the previous session, deduplicated by (kind, path or query), newest first; notApplicable on a first visit (K-052)',
  'core.prior-research@1',
  {
    type: 'object',
    required: ['items'],
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          required: ['kind', 'what'],
          properties: {
            kind: { type: 'string' },
            what: { type: 'string' },
            at: { type: 'string' },
          },
        },
      },
    },
  },
  PRIOR_RESEARCH_MAX,
  async (req, ports) => {
    if (!req.visit) return { kind: 'notApplicable' }
    // First visit: no earlier entry of the Run recorded research, so the read is empty → notApplicable.
    const r = await runRead(ports).priorResearch({
      runId: req.run.id,
      entryKey: req.visit.entryKey,
    })
    if (
      r.kind === 'content' &&
      Array.isArray((r.value as { items?: unknown[] }).items) &&
      (r.value as { items: unknown[] }).items.length === 0
    ) {
      return { kind: 'notApplicable' }
    }
    return fromPort(r, PRIOR_RESEARCH_MAX)
  },
)

export const PEER_REPO_SOURCE = source(
  'core/source/peer-repo',
  "The heads of the other repositories of the Run's plan, at the fixed ref each peer pushed (K-050)",
  'core.peer-heads@1',
  {
    type: 'object',
    required: ['peers'],
    properties: {
      peers: {
        type: 'array',
        items: {
          type: 'object',
          required: ['repo', 'role', 'sha'],
          properties: {
            repo: { type: 'string' },
            role: { type: 'string' },
            runId: { type: ['string', 'null'] },
            sha: { type: ['string', 'null'] },
            contract: {},
          },
        },
      },
    },
  },
  1024 * KIB,
  async (req, ports) => {
    if (!req.run.planId) return { kind: 'notApplicable' }
    const p =
      req.params && typeof req.params === 'object' && !Array.isArray(req.params) ? req.params : {}
    const c =
      p.contract && typeof p.contract === 'object' && !Array.isArray(p.contract) ? p.contract : null
    const contract =
      c && typeof c.station === 'string' && typeof c.type === 'string'
        ? { station: c.station, type: c.type }
        : null
    return fromPort(await runRead(ports).peerHeads({ runId: req.run.id, contract }), 1024 * KIB)
  },
  {
    type: 'object',
    properties: {
      contract: {
        type: 'object',
        required: ['station', 'type'],
        properties: { station: { type: 'string' }, type: { type: 'string' } },
      },
    },
  },
)

// Prior-research items out of Journal bodies: an Agent records what it looked at as progress/note entries
// with `{ read: path }`, `{ search: query }` or `{ kb: query }` (or `{ kind, path|query }`).
export function researchItems(
  rows: Array<{ body: unknown; at: string }>,
  maxBytes = PRIOR_RESEARCH_MAX,
): Array<{ kind: string; what: string; at: string }> {
  const seen = new Set<string>()
  const out: Array<{ kind: string; what: string; at: string }> = []
  let bytes = 2
  for (const r of rows) {
    const b = (r.body && typeof r.body === 'object' ? r.body : {}) as Record<string, unknown>
    const pairs: Array<[string, unknown]> = [
      ['read', b.read],
      ['search', b.search],
      ['kb', b.kb],
      [typeof b.kind === 'string' ? b.kind : '', b.path ?? b.query],
    ]
    for (const [kind, what] of pairs) {
      if (!['read', 'search', 'kb'].includes(kind) || typeof what !== 'string' || !what) continue
      const key = `${kind}\u0000${what}`
      if (seen.has(key)) continue
      const item = { kind, what, at: r.at }
      const n = Buffer.byteLength(JSON.stringify(item)) + 1
      if (bytes + n > maxBytes - 16) return out // the declared size, not a cut (K-052)
      seen.add(key)
      bytes += n
      out.push(item)
    }
  }
  return out
}
