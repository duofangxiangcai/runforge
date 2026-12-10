// Multi-repo shapes the plan checks read (copied from the old workflow/triggers/forge-binding.ts and
// workflow/multi-repo/repo-cap.ts). The values reach the plugins as facts (pkd.repo-set@1).

export interface BindingInterface {
  id: string
  role: 'provider' | 'consumer'
  // The peer's project path.
  peer: string
  check?: 'identical' | 'values' | 'pin'
  // The contract file, relative to the repository root; required by `check: 'identical'`.
  file?: string
  pattern?: string
}

/**
 * How many repositories a set may hold, and whether the home counts. Legacy: 3, and the home always
 * counts. Under project rules: the project's `repo_cap`, counting the repositories that carry a
 * work order, the home only when it carries one.
 */
export interface RepoCap {
  limit: number
  countsHome: 'always' | 'when-grouped'
}

export const LEGACY_REPO_CAP: RepoCap = Object.freeze({ limit: 3, countsHome: 'always' })
