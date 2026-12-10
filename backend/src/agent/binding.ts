import type { BindingDefault, BindingOverride, Capability, ResolvedBinding } from './agent-shape'

// Binding resolution (DESIGN-0015 §Binding resolution) — pure: override → type default. A per-task
// override supplies any subset of `{agent, prompt, skills}`; each present field wins over the default,
// absent fields fall through. With no default and no (complete) override the task cannot run, so this
// throws a clear error rather than inventing an agent.

export class BindingUnresolvableError extends Error {
  constructor(readonly capability: Capability) {
    super(`No binding for capability "${capability}" (no default and no complete override)`)
    this.name = 'BindingUnresolvableError'
  }
}

export function resolveBinding(
  capability: Capability,
  fallbackDefault: BindingDefault | undefined,
  override?: BindingOverride,
): ResolvedBinding {
  // A blank override field ('' or whitespace) counts as absent, so it cannot shadow a valid default
  // and then fail the check below as if there were no default at all.
  const agentId = override?.agentId?.trim() || fallbackDefault?.agentId
  const promptRef = override?.promptRef?.trim() || fallbackDefault?.promptRef
  if (!agentId || !promptRef) {
    throw new BindingUnresolvableError(capability)
  }
  return {
    capability,
    agentId,
    promptRef,
    // skills: an explicit override (even an empty list) replaces the default; otherwise inherit.
    // Copied, never aliased: the result is persisted as the run's `bindingSnapshot`, and a shared
    // array would let a later edit of the default (or the caller's override) rewrite that history.
    skills: [...(override?.skills ?? fallbackDefault?.skills ?? [])],
    localOnly: fallbackDefault?.localOnly ?? false,
  }
}
