// Copied from workflow/triggers/argocd-deploy.mapper.ts (old project). A settled deployment of one
// Argo CD Application: history entries are successes, a failed sync is synthesised from operationState.
export interface DeployBuildView {
  buildId: string
  sha: string
  result: 'success' | 'failed'
}

export interface ArgoCdApplication {
  status?: {
    history?: { id?: number; revision?: string }[]
    operationState?: { phase?: string; syncResult?: { revision?: string } }
  }
}

// Only these two phases are a verdict. Running / Terminating / undefined are uniformly "not yet"
// and produce nothing — the same discipline the Jenkins adapter applied to UNSTABLE, ABORTED and a
// null result: never guess a pass or a fail.
const FAILED_PHASES = new Set(['Failed', 'Error'])

// An Application sourced from an OCI Helm chart records the chart VERSION as its revision, not a
// commit. The Foundation publishes every build as <semver>-<short sha> (or <semver>+<short sha>, the
// build-metadata form), so the commit is the suffix, and the suffix is what the sweep's containment
// check (`isAncestor`) needs; GitLab's merge_base resolves a short sha. Anything else, a git
// revision included, passes through unchanged.
const CHART_VERSION_WITH_COMMIT = /^\d+\.\d+\.\d+[-+]([0-9a-f]{7,40})$/

function commitOf(revision: string): string {
  return CHART_VERSION_WITH_COMMIT.exec(revision)?.[1] ?? revision
}

// Argo CD's status.history records ONLY successful deployments and carries no result field; a
// failure lives in status.operationState alone. So a success comes straight from history, and a
// failure has to be synthesised from the operation state.
export function mapArgoCdApplication(app: ArgoCdApplication): DeployBuildView[] {
  const history = app.status?.history ?? []
  const out: DeployBuildView[] = []
  let maxId = 0

  for (const h of history) {
    // Entries without a usable numeric id are dropped rather than coerced: deploy-read.port.ts
    // requires buildId to stay numerically comparable, and a NaN would lose every comparison in
    // pickDeployCandidates without anything going red.
    if (typeof h.id !== 'number' || typeof h.revision !== 'string' || h.revision === '') continue
    if (h.id > maxId) maxId = h.id
    out.push({ buildId: String(h.id), sha: commitOf(h.revision), result: 'success' })
  }

  const op = app.status?.operationState
  const failedRevision = op?.syncResult?.revision
  if (
    op?.phase &&
    FAILED_PHASES.has(op.phase) &&
    typeof failedRevision === 'string' &&
    failedRevision !== ''
  ) {
    // maxId + 1, not maxId: the failed sync happened after everything in history, and
    // pickDeployCandidates decides "newest" by numeric buildId. Give it anything lower and a
    // failure sitting on top of an older success reads as "the last thing that happened succeeded".
    //
    // This cannot collide with a real future entry: the next successful sync writes history id
    // maxId + 1 too, but by then operationState.phase is Succeeded and no failed entry is emitted.
    out.push({ buildId: String(maxId + 1), sha: commitOf(failedRevision), result: 'failed' })
  }

  return out
}
