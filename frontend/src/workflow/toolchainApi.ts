import { apiFetch } from '@/api'
import { newIdempotencyKey } from './actionsApi'

// The toolchain-image runs (backend toolchain-api/toolchain-runs.controller.ts): one active run of workflow
// `toolchain` per subject repository builds the image that repository's runs execute in. A start is
// the HAC `start` action (admitted and recorded); a refusal answers with its RefusalKind and text.

export interface ToolchainRequest {
  stack?: string
  baseImage?: string
  versions?: Record<string, string>
  packages?: string[]
  note?: string
}

export interface ToolchainStartInput {
  subjectRepo: string
  ref: string
  request?: ToolchainRequest
}

export interface ToolchainStartResult {
  runId: string
  created: boolean
}

export interface ToolchainRunLink {
  runId: string
  station: string
  state: string
  ended: boolean
}

// The repository's runtime binding (config repository): the binding, null when it has none, or why
// it could not be read.
export type ToolchainBinding = Record<string, unknown> | { unreadable: string } | null

export interface ToolchainLookup {
  run: ToolchainRunLink | null
  binding: ToolchainBinding
}

export function startToolchainRun(input: ToolchainStartInput): Promise<ToolchainStartResult> {
  return apiFetch<ToolchainStartResult>('/api/workflow/toolchain-runs', {
    method: 'POST',
    body: input,
    headers: { 'Idempotency-Key': newIdempotencyKey() },
  })
}

/** The newest toolchain run of a repository (null when it has none) and its runtime binding. */
export function fetchToolchainRun(subjectRepo: string): Promise<ToolchainLookup> {
  return apiFetch<ToolchainLookup>('/api/workflow/toolchain-runs', { query: { subjectRepo } })
}
