import type { Attribution } from '../core/audit/audit.store'
import type { ResolvedBinding } from './agent-shape'

// Attribution stamping (DESIGN-0015 §Attribution) — pure. The `{agent, prompt, skills}` tuple is
// stamped on the run and copied onto every write-back artifact the run causes, so any action is
// traceable back to the agent + prompt + skills that produced it (REQ-0021).
export function stampAttribution(binding: ResolvedBinding): Attribution {
  return {
    agent: binding.agentId,
    prompt: binding.promptRef,
    skills: [...binding.skills],
  }
}

// Task 16 (station 4's `admitSignature`, `harness/station4/approval/signer.ts`): the read side of
// attribution, in the exact spirit `impact.port.ts` and `commits.port.ts` set the precedent for.
// `admitSignature`'s self-upgrade check needs "which identities executed the change under review",
// and no production source for that exists yet — querying the audit trail this file's own
// `stampAttribution` writes, for every run that touched a given change, is its own piece of work,
// belonging to a separate plan; station 4's approval station may only depend on it, never build it
// here.
//
// `known: false` is not "no executors" — it is "this read did not happen", and the two must never
// collapse into each other. `commits.port.ts` draws the same line for the same reason: a producer
// that cannot reach its source, or reaches it and the read fails partway, must answer `known:
// false`, never a fabricated `known: true, executors: []`. The direction this matters for here is
// the opposite of `commits.port.ts`'s, though, and it is worth writing down why: an empty-but-known
// commit list only enlarges a residual (safe to under-deliver into), while an empty-but-*unknown*
// executors list would let `admitSignature`'s self-upgrade check pass a reviewer through for the
// one reason it exists to catch — nobody could rule out that the reviewer executed the change.
// **The caller must therefore treat `known: false` as a refusal, never as a pass-through `[]`.**
export type ExecutorsRead = { known: true; executors: readonly string[] } | { known: false }

// The port. Keyed by repo + MR iid — the identifiers a caller already has once a merge request is
// in hand (`sweep.service.ts`'s `readSignatureFacts`), so a real producer can be wired in without
// station 4 or the sweep changing shape around it.
//
// Contract: a producer ANSWERS, it never throws. Every failure — unreachable source, partial read,
// a bug inside the producer — must come back as `{ known: false }`, as `realExecutorsSource` does.
// The type cannot say this (any `Promise` may reject), and the consumer (`signature-facts.ts`) awaits
// the call without a catch, so a producer that rejects aborts the whole signature read instead of
// degrading to the refusal arm.
export type ExecutorsSource = (repo: string, mrIid: string) => Promise<ExecutorsRead>

// The stand-in, in the exact spirit of `stubImpactSource` / `fixedCommitsSource`: it hands back
// one fixed answer regardless of what it is asked about. A future reader must not mistake this for
// the real source — there is no real source yet. Every caller wiring this in today, absent a real
// reader, must pass `{ known: false }` and nothing else: reporting a fabricated executor list (or a
// fabricated empty one) here is exactly the under-delivery `commits.port.ts`'s header warns
// against, made worse by the direction it fails in — silently admitting a self-signed upgrade
// rather than merely under-reporting provenance.
export function standInExecutorsSource(result: ExecutorsRead): ExecutorsSource {
  return async () => result
}
