// The agents the backend runs IN PROCESS: a model call made from inside this process rather than a
// dispatch into a station's Pod. Each is named here by the register key its row carries in
// ops/agent-catalog/agents.yaml (`agent:<name>`), because such an agent has no station to be keyed
// by. agent-catalog.md is where each one gets its owner; this list only says which keys the code
// admits under, and `agent-register.spec.ts` holds the committed file to it.
//
// Not in this list, on purpose: the knowledge-base answer lane, the relay translations, the
// requirement assistant and the merge-request review. They call a model in process too, but none
// of them is an agent the catalogue lists (see the header of agents.yaml).

export const IN_PROCESS_AGENTS = {
  // Stations 0 and 1 call the panel; one instance per criterion, each admitted on its own.
  gatePanel: 'agent:gate-panel',
  // Station 3's merge-readiness panel: the same runner factory, its own lanes and prompt.
  mergeReadinessPanel: 'agent:merge-readiness-panel',
  // Level 1 of the clarification loop: the deciding and the confirming judge.
  productOwner: 'agent:product-owner',
  uiUx: 'agent:ui-ux',
  // The documentation gate's reviewer.
  docReview: 'agent:doc-review',
  // Station 6's documentation agent, and the cross-cutting one that answers a human or MCP request.
  station6Documentation: 'agent:documentation-s6',
  documentation: 'agent:documentation',
  // Station 4: the draft of a human send-back, and the review material.
  sendBackTranslation: 'agent:send-back-translation',
  reviewMaterial: 'agent:review-material',
  // The OOM diagnosis: one tool-less call that classifies an OOM-killed attempt Pod.
  oomDiagnosis: 'agent:oom-diagnosis',
  // The ticket investigator: an advisor run by `advisors/runtime/advisor-run.service.ts`, admitted
  // once per run when the worker claims it.
  ticketInvestigator: 'agent:ticket-investigator',
  // The env investigator: the same advisor layer, pinned to the in-process runtime.
  envInvestigator: 'agent:env-investigator',
} as const

export type InProcessAgent = (typeof IN_PROCESS_AGENTS)[keyof typeof IN_PROCESS_AGENTS]

/**
 * The in-process agents that reach their model through text generation. Four do not: the two
 * panels' reviewers (gate and merge-readiness) run through the panel's own runner, which is admitted
 * by wrapping it (`admitted-reviewer.ts`), and the two advisors (ticket and env investigator) run
 * their own tool loop behind the advisors' model guard, admitted by the advisors' run service.
 */
export const TEXT_GENERATION_AGENTS: readonly InProcessAgent[] = Object.values(
  IN_PROCESS_AGENTS,
).filter(
  (agent) =>
    agent !== IN_PROCESS_AGENTS.gatePanel &&
    agent !== IN_PROCESS_AGENTS.mergeReadinessPanel &&
    agent !== IN_PROCESS_AGENTS.ticketInvestigator &&
    agent !== IN_PROCESS_AGENTS.envInvestigator,
)
