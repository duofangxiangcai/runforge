import type { Capability, ResultKind } from './agent-shape'
import { classifySensitive, type ClassifiableResult, type SensitiveArea } from './sensitive'

// Capability → write-back mapping + the sensitive escalation gate (DESIGN-0015 §Execution loop +
// §Write-back). Pure. Decides what the executor does with an agent's result:
//   - a **sensitive** code result → `escalate` (human review; NEVER an `ai-auto` MR),
//   - a writable result → a bounded, attributed **write-back** through one governed tool,
//     never advancing ticket status.
// The chosen tool is an existing gateway write (the bounded-write allow-list already permits it).

export type Outcome =
  | { kind: 'escalate'; reason: string; areas: SensitiveArea[] }
  | { kind: 'writeback'; tool: string; writeKind: WriteBackKind; summary: string }

// The write-back artefact kinds (DESIGN-0015 §Write-back): an agent-kind thread message / attached
// artifact into the relay, or a draft MR note for code. No kind ever advances ticket status.
export type WriteBackKind = 'thread-message' | 'artifact' | 'draft-mr'

// Which governed write each result kind lands on. `code` → a draft-MR note on GitLab; everything else
// → an agent-kind thread message / artifact on the relay. Both are bounded writes already on the
// governance allow-list (`mr.comment`, `thread.post`).
//
// The `diagram` row is not reached from `AgentExecutor`: a diagram run is draft-only and returns
// before `planOutcome` (a relay write of a diagram would 404, see the executor). It stays because the
// table is a `Record<ResultKind, …>`, so this gate answers for every kind it can be handed; do not
// read it as a reason to route diagram runs through write-back again. The tool ids are the gateway's
// own tool names, which `tool-gateway.service.ts` resolves (an unknown one is refused there).
const WRITE_TOOL: Record<ResultKind, { tool: string; writeKind: WriteBackKind }> = {
  code: { tool: 'gitlab.mr.comment', writeKind: 'draft-mr' },
  diagram: { tool: 'erpnext.thread.post', writeKind: 'artifact' },
  requirements: { tool: 'erpnext.thread.post', writeKind: 'artifact' },
  text: { tool: 'erpnext.thread.post', writeKind: 'thread-message' },
}

export function planOutcome(capability: Capability, result: ClassifiableResult): Outcome {
  const verdict = classifySensitive(result)
  if (verdict.sensitive) {
    return {
      kind: 'escalate',
      reason: `Sensitive change (${verdict.areas.join(', ')}) — human review required, not ai-auto`,
      areas: verdict.areas,
    }
  }
  const mapping = WRITE_TOOL[result.kind]
  return {
    kind: 'writeback',
    tool: mapping.tool,
    writeKind: mapping.writeKind,
    summary: `${capability} result written back as ${mapping.writeKind}`,
  }
}
