// mount() — VEX.md §9.4, K-055. Pure: no I/O, no clock, no randomness; the same input gives the same plan.
// Over the context Budget the mount is refused, never truncated. Two inputs on one path are tolerated only
// when byte-identical (K-035).
import { canonicalJson, type Evidence, type FactValue, type Finding } from '../ph/sdk'

export interface MountInputValue {
  name: string
  fact: FactValue
  mountAt: 'harness' | 'worktree'
  /** worktree inputs: the Deliverable Artifact and its original paths (K-042) */
  worktree?: { artifactRef: string; paths: string[] }
}
export interface MountInput {
  station: string
  phase: string
  unit: string
  ticket: { system: string; key: string; body: string }
  identifiers: Record<string, string | number | null>
  guide: string
  inputs: MountInputValue[]
  notes: Array<{ name: string; kind: 'NOT-READ' | 'NOT-FULLY-READ'; text: string }>
  journal: Array<{ kind: string; body: unknown; visible: boolean }>
  lastFailure: Finding[]
  humanSendbacks: Array<{ at: string; text: string }>
  disclosures: Array<{ gateId: string; text: string }>
  tools: Array<{ name: string; input: string }>
  size: 'light' | 'heavy'
  durationBudgetS: number
  contextTokens: number
  reentry: boolean
  toolsEndpoint: string // '/v1/attempts/{id}/tools'
}
export interface MountPlan {
  files: Array<{ path: string; content: string; from: string }>
  worktree: Array<{ artifactRef: string; paths: string[] }>
  tools: Array<{ name: string; input: string; endpoint: string }>
  instructions: string
  estimateTokens: number
}
export type MountReject = {
  kind: 'reject'
  reason: 'mount-conflict' | 'mount-over-budget'
  detail: Evidence
}

// ponytail: 4 bytes per token estimate; swap for the CLI family's tokenizer if mounts sit near the limit.
const estimate = (s: string): number => Math.ceil(Buffer.byteLength(s) / 4)

export function mount(m: MountInput): MountPlan | MountReject {
  const files: MountPlan['files'] = []
  const byPath = new Map<string, { content: string; from: string }>()
  const keyPaths = new Map<string, string>()
  const put = (path: string, content: string, from: string): MountReject | null => {
    const prev = byPath.get(path)
    if (prev && prev.content !== content) {
      return {
        kind: 'reject',
        reason: 'mount-conflict',
        detail: { message: `${prev.from} and ${from} write ${path}` },
      }
    }
    const kp = keyPaths.get(from)
    if (kp && kp !== path && !from.startsWith('core:')) {
      return {
        kind: 'reject',
        reason: 'mount-conflict',
        detail: { message: `${from} mounted at ${kp} and ${path}` },
      }
    }
    keyPaths.set(from, path)
    if (!prev) {
      byPath.set(path, { content, from })
      files.push({ path, content, from })
    }
    return null
  }

  const visibleJournal = m.journal.filter((j) => j.kind !== 'failure' || j.visible) // K-030
  const core: Array<[string, string]> = [
    ['ticket.md', `# ${m.ticket.system} ${m.ticket.key}\n\n${m.ticket.body}\n`],
    [
      'journal.md',
      visibleJournal.map((j) => `- [${j.kind}] ${canonicalJson(j.body)}`).join('\n') + '\n',
    ],
    ['last-failure.md', renderLastFailure(m.lastFailure, m.humanSendbacks)],
    ['guide.md', m.guide],
    ['identifiers.json', canonicalJson(m.identifiers)],
    [
      'tools.json',
      canonicalJson(
        m.tools.map((t) => ({
          name: t.name,
          input: t.input,
          endpoint: `${m.toolsEndpoint}/${t.input}`,
        })),
      ),
    ],
  ]
  for (const [p, c] of core) {
    const r = put(p, c, `core:${p}`)
    if (r) return r
  }
  const worktree: MountPlan['worktree'] = []
  for (const i of [...m.inputs].sort((a, b) => a.name.localeCompare(b.name))) {
    if (i.fact.state !== 'content') continue
    if (i.mountAt === 'worktree' && i.worktree) {
      worktree.push(i.worktree)
      continue
    }
    if (i.name === 'prior-research' && !m.reentry) continue // K-052
    const v = i.fact.value
    const r =
      typeof v === 'string'
        ? put(`inputs/${i.name}.md`, v, i.name)
        : put(`inputs/${i.name}.json`, canonicalJson(v), i.name)
    if (r) return r
  }
  for (const n of m.notes) {
    const r = put(`inputs/${n.name}.${n.kind}.md`, n.text, `note:${n.name}`)
    if (r) return r
  }
  const instructions = [
    m.guide.trim(),
    ...m.disclosures.map((d) => `## Gate ${d.gateId}\n${d.text}`),
    m.size === 'light' ? 'This Workspace is light: do not install dependencies.' : '',
    `Duration Budget: ${m.durationBudgetS} s.`,
  ]
    .filter((s) => s.length > 0)
    .join('\n\n')
  const estimateTokens = files.reduce((n, f) => n + estimate(f.content), 0) + estimate(instructions)
  if (estimateTokens > m.contextTokens) {
    return {
      kind: 'reject',
      reason: 'mount-over-budget',
      detail: { message: `mount needs ~${estimateTokens} tokens, Budget ${m.contextTokens}` },
    }
  }
  return {
    files,
    worktree,
    tools: m.tools.map((t) => ({ ...t, endpoint: `${m.toolsEndpoint}/${t.input}` })),
    instructions,
    estimateTokens,
  }
}

function renderLastFailure(findings: Finding[], sendbacks: MountInput['humanSendbacks']): string {
  const f = findings.map(
    (x) => `## ${x.severity}: ${x.title}\n- fault: ${x.fault}\n- ref: ${x.ref}\n\n${x.detail}\n`,
  )
  const s = sendbacks.map((x) => `## Human send-back ${x.at}\n\n${x.text}\n`) // K-051: full text, every one
  return [...f, ...s].join('\n') || 'No open failure.\n'
}
