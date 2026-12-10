import type { ResultKind } from './agent-shape'

// THERE ARE TWO SENSITIVE-SURFACE CLASSIFIERS IN THIS CODEBASE, ON PURPOSE. Read this before
// "fixing" one.
//
//  · THIS file: keyword markers over the whole result text. Consumers: `agent/outcome.ts`
//    (`planOutcome`) → `agent-executor.service.ts` → run state `escalated` →
//    `workflow/engine/station-actions.ts` → the `agent-escalated` signal; plus `mr-review/compose.ts`
//    and, through it, `mr-review/model-review.ts`. Broad on purpose (false-positive bias), and
//    correspondingly noisy: `role` / `session` / `token` / `price` make almost any real change
//    "sensitive".
//  · `harness/attempt/sensitive-surface.ts`: the newer one, for the harness publish path. It decides
//    escalation by the changed **paths** (an operator-supplied table in `HARNESS_SENSITIVE_PATHS`),
//    keeps a deliberately narrowed keyword list as a non-escalating hint only, and fails CLOSED on an
//    unusable table or an unreadable diff. Its rationale for narrowing is written at its
//    `KEYWORD_MARKERS`.
//
// Which one wins: for anything going through `harness/attempt/publish.service.ts`, the path-based one.
// This file stays as-is for the AgentExecutor route (the migration path for agent-run stations that
// declare no harness, see the migration-era branch in `station-actions.ts`) and for mr-review, whose
// escalation gate is this deterministic classifier by design
// (`docs/superpowers/specs/2026-06-22-mr-review-real-model-design.md`).
//
// The keyword relationship is pinned rather than synced: `KEYWORD_MARKERS` is exactly `MARKERS` below
// minus ten words, each narrowed out for a reason written at `KEYWORD_MARKERS`, and
// `harness/attempt/sensitive-surface.spec.ts` fails when a keyword is added to or removed from only
// one of the two tables. Changing a keyword here is therefore a decision about both files: add it
// there too, or add it to that spec's narrowed-out list with a reason.
//
// Sensitive-change classification (DESIGN-0015 §Sensitive-change rule; REQ-0004 glossary / REQ-0028).
// Pure. A code result that touches schema / auth / payment / PII must be **escalated to a human** and
// is **never `ai-auto`**. Only `code` results can be sensitive (a diagram or text never ships an MR).
// This is the demo classifier — a heuristic over the result's declared areas + content; a real
// deployment shares REQ-0028's classifier behind the same `classifySensitive` signature.

export type SensitiveArea = 'schema' | 'auth' | 'payment' | 'pii'

// Markers grouped by area — kept conservative (false-positive bias): when unsure, escalate.
// Exported for the pinning spec only (see the header); keep each a single `\b(a|b|c)\b` group.
export const MARKERS: Record<SensitiveArea, RegExp> = {
  schema: /\b(migration|alter table|create table|drop column|schema|ddl)\b/i,
  auth: /\b(auth|password|token|secret|credential|oauth|jwt|session|login|permission|role)\b/i,
  payment: /\b(payment|billing|invoice|sepa|iban|charge|refund|payout|price)\b/i,
  pii: /\b(pii|personal data|email address|phone number|address|birthdate|ssn|passport)\b/i,
}

export interface SensitiveVerdict {
  sensitive: boolean
  areas: SensitiveArea[]
}

export interface ClassifiableResult {
  kind: ResultKind
  // The agent may self-declare the areas it touched; we still scan the content as a backstop.
  areas?: string[]
  content?: string
}

export function classifySensitive(result: ClassifiableResult): SensitiveVerdict {
  if (result.kind !== 'code') {
    return { sensitive: false, areas: [] }
  }
  const haystack = [result.content ?? '', ...(result.areas ?? [])].join('\n')
  const declared = new Set((result.areas ?? []).map((a) => a.toLowerCase()))
  const hit: SensitiveArea[] = []
  for (const area of Object.keys(MARKERS) as SensitiveArea[]) {
    if (declared.has(area) || MARKERS[area].test(haystack)) {
      hit.push(area)
    }
  }
  return { sensitive: hit.length > 0, areas: hit }
}
