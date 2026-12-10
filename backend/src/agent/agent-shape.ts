import type { Attribution } from '../core/audit/audit.store'
import type { EntryPoint } from '../core/prompts/prompt-shape'

// DESIGN-0015 (REQ-0015 binding + REQ-0017 execution) — the feature data model. The *abstraction*
// (descriptor / SPI / registry / provider seam) is REQ-0020; this module models only what the feature
// persists and resolves: bindings (admin/user config) and runs. The agent catalog is NOT modelled
// here — it is the REQ-0020 registry of agent descriptors.

// A task type a human binds an agent to (DESIGN-0015 §Data model `binding_default.capability`). These
// line up 1:1 with the REQ-0023 prompt entry points, so a binding's `promptRef` is one of them.
// The union stays written out because the frontend mirror cross-check reads it literally. The
// runtime list is built from a Record over it, so a member missing from either side fails to compile.
export type Capability = 'diagram' | 'test-gen' | 'code-review' | 'commit' | 'ticket-create-assist'

const CAPABILITY_SET: Record<Capability, true> = {
  diagram: true,
  'test-gen': true,
  'code-review': true,
  commit: true,
  'ticket-create-assist': true,
}

export const CAPABILITIES: readonly Capability[] = Object.keys(CAPABILITY_SET) as Capability[]

// The REQ-0023 entry points a binding's `promptRef` may name, as a runtime list the HTTP boundary
// validates against (`agent.controller.ts`), so a typo is a 400 at the binding rather than a run
// error at `prompts.lookup`. `satisfies` keeps every entry a real `EntryPoint`.
export const PROMPT_REFS = [
  ...CAPABILITIES,
  'kb-assistant',
] as const satisfies readonly EntryPoint[]

// The shape of an agent's result. `code` is the only kind that can carry a sensitive change and
// therefore the only kind that can escalate (DESIGN-0015 §Sensitive-change rule).
export type ResultKind = 'diagram' | 'requirements' | 'code' | 'text'

// A per-type default binding (back office) — the `binding_default` row. `localOnly` forces a local
// agent regardless of the task (e.g. an admin policy); a sensitive task forces local at run time too.
export interface BindingDefault {
  capability: Capability
  agentId: string // → REQ-0020 descriptor id
  promptRef: string // → REQ-0023 entry point
  skills: readonly string[]
  localOnly: boolean
  updatedAt: string
  updatedBy: string
}

// A per-task override at point of use — any subset of the tuple overrides the default for one run.
export interface BindingOverride {
  agentId?: string
  promptRef?: string
  skills?: readonly string[]
}

// The effective binding after resolution (override → default). What the executor runs, and what a
// run persists as its `bindingSnapshot`: `skills` is readonly and `resolveBinding` copies it, so a
// later edit of a default (or of the caller's override) cannot rewrite a run's history.
export interface ResolvedBinding {
  capability: Capability
  agentId: string
  promptRef: string
  skills: readonly string[]
  localOnly: boolean
}

export type RunStatus = 'queued' | 'running' | 'done' | 'error' | 'escalated'

// A persisted run record (the `run` table). `correlationId` is shared with every write the run causes
// (REQ-0021 trace); `attribution` is stamped from the resolved binding and copied onto each write-back.
export interface RunRecord {
  id: string
  capability: Capability
  // The username of the principal that started the run — the owner, and the only thing the read
  // routes can scope on. `attribution` cannot serve: it names the agent/prompt/skills the binding
  // resolved to, never a human. Stamped once, at create, from the authenticated identity (never
  // taken from the client), so it is as forge-proof as the attribution beside it.
  startedBy: string
  agentId: string
  bindingSnapshot: ResolvedBinding
  attribution: Attribution
  status: RunStatus
  correlationId: string
  summaryStatus?: string // human-readable last line (Home AI Agents list)
  // What the run produced, one of three shapes written by `agent-executor.service.ts`:
  //   - diagram:   `{ kind: 'diagram', ...DiagramArtifact, text }`
  //   - escalated: `{ kind: ResultKind, areas: SensitiveArea[], text }`
  //   - written back: `{ writeKind, tool, write, text }` (`write` is the gateway result's `data`)
  // `text` is the model's answer, absent when the mock provider ran.
  resultRef?: Record<string, unknown>
  outcomeReason?: string
  // ISO-8601 (`new Date().toISOString()`): `RunStore.list()` orders runs by comparing these strings,
  // which is only correct for fixed-width ISO timestamps.
  startedAt: string
  finishedAt?: string // ISO-8601; absent while the run is queued or running
}
