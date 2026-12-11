// Port views the S5 plugins call (PKD §10 A-7). The deploy observation methods are EXT's
// DeployObservationPort (edges/ext/ports/deploy); the config-repository and branch-protection reads
// are optional: an adapter that lacks one makes the Source answer `port-unconfigured`, never an empty
// value (PI-4, F-222).
import type { PortRead } from '../../../lib/plugin'

type Ctx = {
  correlation: Record<string, string | undefined>
  deadline?: string
  signal?: AbortSignal
}

export interface DeploymentFactsView {
  env: string
  app: string
  id: string
  commit: string
  result: 'success' | 'failed'
}
export interface ProbeFactsView {
  env: string
  app: string
  health: string
  sync: string
  operationPhase: string | null
  revision: string | null
}
export interface DeployObservationReadPort {
  readDeployments(env: string, app: string, ctx: Ctx): Promise<PortRead<DeploymentFactsView[]>>
  readProbe(env: string, app: string, ctx: Ctx): Promise<PortRead<ProbeFactsView>>
}

export interface RuntimeBindingView {
  repo: string
  env?: string
  profileKey?: string
  active: boolean
  observedAt?: string
}
export interface ReleaseConfigReadPort {
  // The ladder of the repository's release target, lowest level first (K-365).
  readLadder?(repo: string, ctx: Ctx): Promise<PortRead<unknown>>
  // The repository's runtime binding (repo × env); absent when the repository has none (K-370).
  readRuntimeBinding?(repo: string, ctx: Ctx): Promise<PortRead<RuntimeBindingView>>
}

export interface ProtectedBranchView {
  branch: string
  protected: boolean
  pushAccess: string[]
  mergeAccess: string[]
  allowForcePush: boolean
}
export interface ReleaseGitReadPort {
  readFile(
    project: string,
    ref: string,
    path: string,
    maxBytes: number,
    ctx: Ctx,
  ): Promise<PortRead<string>>
  readProtectedBranch?(
    project: string,
    branch: string,
    ctx: Ctx,
  ): Promise<PortRead<ProtectedBranchView>>
}
