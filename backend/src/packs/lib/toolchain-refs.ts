// Toolchain-flow names both packs need: PKT opens the MRs, PKD's ci-cause Source (of: toolchainMr |
// bindingMr) finds them. Shared pack data, not a component, so neither pack imports the other (FF-10).

// The toolchain repository the author's change is merged into.
export const TOOLCHAIN_IMAGE_REPO =
  process.env.TOOLCHAIN_IMAGE_REPO || 'workbench-demo/ai-workbench-toolchains'

/** The toolchain MR's branch: one per Run, derived from it so open-mr and merge-mr agree. */
export const toolchainBranchOf = (runId: string): string => `toolchain-image/run-${runId}`
/** The binding MR's branch, likewise (handed to proposeBinding as `branch`). */
export const bindingBranchOf = (runId: string): string => `toolchain-config/run-${runId}`
