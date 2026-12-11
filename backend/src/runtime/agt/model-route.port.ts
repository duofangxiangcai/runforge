// The minimal MGW surface AGT needs (components/MGW.md §2: listPurposes, routeIndependent, call).
// MGW implements it and provides it under MODEL_ROUTE_PORT; AGT never implements MGW.

// String token: MGW binds it by name and imports only the type (FF-10: no MGW -> AGT edge).
export const MODEL_ROUTE_PORT = 'MODEL_ROUTE_PORT'

export interface PurposeInfo {
  name: string
  tools: boolean
  countsToBudget: boolean
  localOnly: boolean
}

export interface ModelCallRequest {
  purpose: string
  model: string
  system: string
  user: string
  timeoutMs: number
}

export interface ModelCallContext {
  attribution: {
    runId?: string
    ticketId?: string
    actionId?: string
    agentId?: string
    agentVersion?: string
  }
}

export interface ModelRoutePort {
  listPurposes(): Promise<PurposeInfo[]>
  /** True when the reviewer model resolves to a route independent of the author's. */
  routeIndependent(authorModel: string, reviewerModel: string, purpose: string): Promise<boolean>
  /** One in-process model call. Throws on transport failure; AGT applies `transportRetry`. */
  call(ctx: ModelCallContext, req: ModelCallRequest): Promise<{ text: string }>
}

/** Optional HLT hook; AGT only raises. HLT provides it later. */
export const AGT_ALERT_PORT = Symbol('AGT_ALERT_PORT')
export interface AgtAlertPort {
  raise(subject: string, cause: string, evidence: Record<string, unknown>): void | Promise<void>
}

/** CAP's docs-run Workspace as AGT uses it for in-process calls with file tools (K-127). */
export const DOCS_RUN_PORT = Symbol('DOCS_RUN_PORT')
export interface DocsRunPort {
  request(): Promise<{ workspaceId: string } | { busy: true }>
  /** Runs the agent in the Workspace (through MGW) and returns the change list it proposed. */
  runAgent(
    workspaceId: string,
    run: {
      agentId: string
      version: string
      system: string
      user: string
      model: string
      purpose: string
    },
  ): Promise<{ changes: { path: string; content: string }[] }>
  /** All-or-nothing: temp files, one rename step; returns the undo log. */
  applyChangeSet(
    workspaceId: string,
    changes: { path: string; content: string }[],
  ): Promise<{ path: string; before: string | null }[]>
  release(workspaceId: string): Promise<void>
}

/** CAP's `v_shed_level`: at level >= 1 advisor runs (SAT) are refused as `busy` (bulkhead inside the shed set). */
// String token: CAP binds it by name and imports only the type (FF-10: no CAP -> AGT edge).
export const AGT_SHED_PORT = 'AGT_SHED_PORT'
export interface AgtShedPort {
  level(): Promise<number>
}
