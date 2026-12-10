// The closed vocabulary, and the tool class each intent permits.
//
// **The workbench owns the list of intents** (`UC-KNOW-19`). A free-text intent makes routing
// unpredictable and evals impossible, so an intent outside this list is refused with the list
// rather than matched to the nearest entry: "the harness makes no best-effort match".
//
// Which intent permits which class is POLICY and lives here. Which tool falls in which class is
// knowledge about the harness and lives in the hook, where the gate reads it on every tool call and
// cannot afford a round trip (`session-rules.ts`, mirrored from `agentkit`).

import { TOOL_CLASSES, type ToolClass } from './session-rules'

/**
 * Six intents over three nested classes.
 *
 * Six rather than three, and the shape is the reason. Three intents matching the three classes one
 * to one are the cheapest thing to implement, and they make the intent carry no information the
 * gate does not already have — while `UC-KNOW-32` exists precisely to make the intent a SECOND
 * RETRIEVAL KEY, because "a guideline that governs how the work is done does not match the topic of
 * the task". `implementing` and `documenting` permit the same tools and draw completely different
 * guidelines, and that difference is the whole point.
 */
export const INTENTS: Readonly<Record<string, ToolClass>> = {
  exploring: 'read',
  reviewing: 'read',
  documenting: 'write',
  implementing: 'write',
  debugging: 'execute',
  operating: 'execute',
}

/** The vocabulary, in a stable order, as a refusal hands it back. */
export const VOCABULARY: readonly string[] = Object.keys(INTENTS)

export interface ParsedIntent {
  intent: string
  toolClass: ToolClass
}

/**
 * The intent a session declared, or `null` when the vocabulary does not contain it.
 *
 * No trimming, no case folding, no nearest match. A caller that sent ` Implementing ` sent
 * something the vocabulary does not contain, and the honest answer names the six it does: a
 * silently corrected intent is one the telemetry then counts as the corrected one, and the
 * distribution `UC-KNOW-25` watches for a gamed vocabulary would be measuring the correction.
 */
export function parseIntent(raw: unknown): ParsedIntent | null {
  if (typeof raw !== 'string') return null
  const toolClass = Object.hasOwn(INTENTS, raw) ? INTENTS[raw] : undefined
  return toolClass ? { intent: raw, toolClass } : null
}

/**
 * Whether `intentClass` covers `toolClass`, the classes being nested narrow to wide.
 *
 * **Nothing in this repository calls this, and no gate here depends on it.** Written down because a
 * policy helper that looks like a gate is read as one. Where the nesting rule actually lives, as of
 * this writing:
 *
 *   - The OPERATIVE copy is `agentkit`'s `plugin/hooks/lib/pure.js`. The hooks run from the plugin
 *     repository, so the tool call is refused there and never on this server.
 *   - The copy THIS repository states and asserts against is `permits` in `session-rules.ts`, which
 *     makes the same narrow-to-wide comparison and already denies an unknown class. It is what the
 *     `UC-DEV-19` claim in `uc-dev-19.spec.ts` exercises, and that claim is what the corpus scanner
 *     (`uc-runner/consistency.spec.ts`, walking `backend/src`) collects. `classPermits` is named by
 *     no claim.
 *   - `session-rules.ts`'s "policy ... lives in `intent-vocabulary.ts`" is about `INTENTS` — which
 *     INTENT permits which CLASS — and that table is live: `parseIntent` feeds `IntentService`,
 *     which hands the class back through `session-toolset.ts`. It is not a statement about this
 *     function, which compares two CLASSES.
 *
 * So this is a third statement of a rule two other places already carry. Keep it in step with
 * `permits` rather than letting the two drift, and do not read a call site into its existence.
 *
 * Unknown denies, for the same reason `permits` does: both lookups return -1 for a class
 * `TOOL_CLASSES` does not hold, and `-1 <= -1` made an unrecognised class permit itself while an
 * unrecognised tool class was narrower than everything and permitted by every intent. The parameters
 * are widened past `ToolClass` deliberately — a policy gate that is only closed by a type is open to
 * every caller the type does not reach.
 * @public test-support: imported by intent-vocabulary.spec.ts
 */
export function classPermits(
  intentClass: ToolClass | (string & {}) | undefined | null,
  toolClass: ToolClass | (string & {}) | undefined | null,
): boolean {
  const held = TOOL_CLASSES.indexOf(intentClass as ToolClass)
  const wanted = TOOL_CLASSES.indexOf(toolClass as ToolClass)
  if (held === -1 || wanted === -1) return false
  return wanted <= held
}
