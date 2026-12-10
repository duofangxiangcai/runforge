import type { WriteWorkspace, WriteWorkspacePort } from './write-shapes'

// The injection token for the workspace of D1, and the binding a deployment gets when it cannot
// open one at all.
//
// `WriteWorkspacePort` itself lives in `write-shapes.ts` with the rest of the seam, because two
// later packages code against it (`write-shapes.ts:1-5`). What lives here is the wiring: the symbol
// the module provides under, and the refusal.

export const WRITE_WORKSPACE = Symbol('WRITE_WORKSPACE')

// A named error rather than a mock that pretends to succeed. This is the model
// `harness/config-model/config-write.port.ts:32-45` establishes for exactly this situation, and the
// argument transfers unchanged: the caller has to be able to say "this deployment has no workspace
// attached" instead of showing a draft that does not exist.
//
// The message names the two settings somebody has to set, and not merely the fact that something is
// missing. A refusal that says "not configured" sends whoever reads it looking, and the two things
// it could be are exactly the two things this error can name.
export class WorkspaceUnavailable extends Error {
  constructor() {
    super(
      'no wiki write workspace is configured: set KB_WIKI_BASE_URL (the wiki base URL) and ' +
        'KB_WRITE_WORKSPACE_ROOT (the workspace root the server owns)',
    )
    this.name = 'WorkspaceUnavailable'
  }
}

// Bound when `parseGitWorkspaceConfig` returns null. It refuses rather than resolving with an empty
// workspace, which is the same fail-closed choice the plan makes for the doc-review port (plan 5.2,
// "a deployment without the reviewer gets a port that refuses by name rather than a mock that
// pretends to succeed"): an empty workspace would produce an empty draft, an empty draft passes
// every mechanical check, and the gate would look healthy while authorizing nothing real.
export class UnavailableWorkspacePort implements WriteWorkspacePort {
  open(_wiki: string, _chain: string): Promise<WriteWorkspace> {
    return Promise.reject(new WorkspaceUnavailable())
  }
}
