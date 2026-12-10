import { defineStore } from 'pinia'
import { ApiError, apiFetch, nestMessages, type ApiFetchOptions } from '@/api'
import { createRequestSequence, surfaced } from '@/utils/asyncGuard'
import type { ProjectRepoRole } from '@/stores/projects'

// A workbench project's dependency scan (design record 2026-11-04, §7), hand-mirrored from
// backend/src/workflow/dependency-scan/dependency-scan.service.ts and dependency-tree.ts.

export type EdgeKind = 'parent' | 'dependency' | 'bom' | 'npm'

export interface EdgeEvidence {
  path: string
  section: string
  coordinate: string
  version?: string
}

export interface ScanEdge {
  consumer: string
  provider: string
  kind: EdgeKind
  evidence: EdgeEvidence[]
}

export interface ExternalLeaf extends EdgeEvidence {
  kind: EdgeKind
}

export interface ScanNode {
  project: string
  root: boolean
  depth: number
  treeParent: string | null
  expanded: boolean
  sha?: string
  ref?: string
  // `ok`, or why the repository could not be read.
  outcome: string
  manifests: string[]
  produces: string[]
  scm: string[]
  externals: ExternalLeaf[]
  externalsTruncated: boolean
  unresolved: string[]
}

export interface ScanRoot {
  project: string
  ref?: string
  refFrom: 'line' | 'default-branch'
  sha?: string
  outcome: string
}

export interface ScanResult {
  projectId: number
  line: string
  roots: ScanRoot[]
  index: {
    listing: string
    listed: number
    unchanged: number
    read: number
    failed: { project: string; reason: string }[]
    truncated: boolean
    // What the listing read: the configured GitLab groups, or (none set) the namespaces of the
    // repositories the scan named. Absent on a result from before both were reported.
    roots?: string[]
    rootsFrom?: 'group' | 'namespaces'
    // Roots that could not be listed; their projects were indexed only when the scan named them.
    failedGroups?: { group: string; reason: string }[]
  }
  indexedProjects: number
  tree: {
    nodes: ScanNode[]
    edges: ScanEdge[]
    truncated: { depth: boolean; nodes: boolean }
  }
}

export interface ScanRequest {
  projectId: number
  line: string
  roots: string[]
  // The set the scan ran for (addendum 2026-11-05, E3): the project's repositories when it was
  // asked for, in lower case and sorted. Absent on a scan from before the set was recorded.
  set?: string[]
}

export interface ScanProgress {
  phase: 'index' | 'roots' | 'tree'
  done: number
  total: number
}

export interface RunningScan {
  projectId: number
  request?: ScanRequest
  requestedBy?: string
  startedAt?: string
  progress?: ScanProgress | null
}

export interface FinishedScan {
  request: ScanRequest
  requestedBy: string
  startedAt: string
  finishedAt: string
  outcome: 'done' | 'failed' | 'cancelled'
  result?: ScanResult
  error?: string
  cancelledBy?: string
}

export interface DependencyScanView {
  configured: boolean
  state: 'idle' | 'running'
  // Another project's scan shows only its project id.
  running: RunningScan | null
  pending: { projectId: number; requestedBy?: string } | null
  last: FinishedScan | null
}

export interface ScanSaveBody {
  nodes: { repo: string; role: ProjectRepoRole }[]
  edges: { consumer: string; provider: string }[]
  note?: string
}

export interface ScanSaveResult {
  ok: true
  nodes: {
    repo: string
    role: ProjectRepoRole
    outcome: 'written' | 'unchanged' | 'refused'
    errors?: { field: string; reason: string }[]
  }[]
  pairs: { ok: true; generation: number } | { ok: false; errors: { reason: string }[] } | null
}

// The dependants of one repository (addendum 2026-11-05, E6), hand-mirrored from
// backend/src/workflow/dependency-scan/dependants.ts and the service's `DependantsResult`.
export interface Dependant {
  project: string
  // 1 for a direct dependant, n for one reached through n - 1 others.
  depth: number
  // The repository it was reached through.
  via: string
  // Its role in the project's set, or null when it is not in the set.
  member: ProjectRepoRole | null
  edges: ScanEdge[]
}

export interface DependantsAnswer {
  repo: string
  transitive: boolean
  indexedSha: string
  indexedAt: string
  // `unchecked`: GitLab could not confirm the index holds the repository at its head.
  headCheck: 'current' | 'unchecked'
  truncated: boolean
  dependants: Dependant[]
}

// Why the index cannot answer yet: nothing indexed, the repository not indexed, or indexed at an
// older commit than its head. Each means a scan has to run first.
export type ScanFirstReason = 'empty' | 'not-indexed' | 'stale'

export type DependantsRead =
  { ok: true; answer: DependantsAnswer } | { ok: false; scanFirst: ScanFirstReason; reason: string }

/** The repository names a scan records as its set: in lower case, each once, sorted. */
export function scanSetOf(repos: readonly string[]): string[] {
  return [...new Set(repos.map((r) => r.trim().toLowerCase()))].sort()
}

interface DependencyScanState {
  projectId: number | null
  view: DependencyScanView | null
  loading: boolean
  error: string | null
}

// The failure with the backend's reason as its message (Nest puts it in `message`, sometimes an
// array). A network failure or anything that is no ApiError stays as it is.
function withReason(err: unknown): unknown {
  if (!(err instanceof ApiError) || err.isNetwork) return err
  const reasons = nestMessages(err.body)
  return err.withMessage(reasons.length ? reasons.join(', ') : `Request failed (${err.status})`)
}

async function http<T>(url: string, init?: ApiFetchOptions): Promise<T> {
  try {
    return await apiFetch<T>(url, init)
  } catch (err) {
    throw withReason(err)
  }
}

/**
 * The server refused a start because the one scan slot is taken (409): another project's scan runs
 * or waits. No failure of the scan; the dialog says so in its own words.
 */
export function isScanBusy(err: unknown): boolean {
  return err instanceof ApiError && !err.isNetwork && err.status === 409
}

const scanUrl = (id: number, path = '') => `/api/projects/${id}/dependency-scan${path}`

// The status is polled while a scan runs; a poll for a project the dialog has left must not land.
const reads = createRequestSequence()

export const useDependencyScanStore = defineStore('dependencyScan', {
  state: (): DependencyScanState => ({ projectId: null, view: null, loading: false, error: null }),

  getters: {
    result: (s): ScanResult | null => s.view?.last?.result ?? null,
    // A scan of THIS project is running (another project's scan shows only its id).
    runningHere: (s): boolean =>
      s.view?.state === 'running' && s.view.running?.projectId === s.projectId,
    // The last finished scan no longer covers the project's set `repos` (addendum 2026-11-05, E3):
    // there is none, it names no set, or the set it ran for differs. A failed or cancelled scan is
    // judged by its set like a done one, so its failure is shown rather than run again.
    staleFor:
      (s) =>
      (repos: readonly string[]): boolean => {
        const recorded = s.view?.last?.request.set
        if (!recorded) return true
        const ran = scanSetOf(recorded)
        const now = scanSetOf(repos)
        return ran.length !== now.length || ran.some((r, i) => r !== now[i])
      },
  },

  actions: {
    // Resolves whether the read landed: false when a newer read or start, or a close, replaced it,
    // so the caller does not judge a view that is no longer its own.
    async load(projectId: number): Promise<boolean> {
      const token = reads.begin()
      if (this.projectId !== projectId) this.view = null
      this.projectId = projectId
      this.loading = true
      try {
        const view = await http<DependencyScanView>(scanUrl(projectId))
        if (reads.isCurrent(token)) {
          this.view = view
          this.error = null
        }
      } catch (e) {
        if (reads.isCurrent(token)) {
          this.error = e instanceof Error ? e.message : 'Failed to read the dependency scan'
        }
      } finally {
        if (reads.isCurrent(token)) this.loading = false
      }
      return reads.isCurrent(token)
    },

    async start(projectId: number, body: { roots?: string[]; line?: string }) {
      const token = reads.begin()
      const out = await surfaced(
        () => http<{ view: DependencyScanView }>(scanUrl(projectId), { method: 'POST', body }),
        'Failed to start the dependency scan',
        (message, error) => {
          if (reads.isCurrent(token) && !isScanBusy(error)) this.error = message
        },
      )
      if (reads.isCurrent(token)) {
        this.projectId = projectId
        this.view = out.view
        this.error = null
      }
    },

    async cancel(projectId: number) {
      await surfaced(
        () => http(scanUrl(projectId, '/cancel'), { method: 'POST', body: {} }),
        'Failed to cancel the dependency scan',
        (message) => (this.error = message),
      )
      await this.load(projectId)
    },

    // Rejects into the dialog, which shows what was refused beside the tree.
    async save(projectId: number, body: ScanSaveBody): Promise<ScanSaveResult> {
      return surfaced(
        () => http<ScanSaveResult>(scanUrl(projectId, '/save'), { method: 'POST', body }),
        'Failed to save from the dependency scan',
        (message) => (this.error = message),
      )
    },

    // The dependants of one repository from the stored index (addendum 2026-11-05, E6): direct
    // ones, and dependants of dependants only when asked. "Run a scan first" is an answer, not a
    // failure; anything else rejects with the server's reason. Read on demand, not kept here.
    async listDependants(
      projectId: number,
      repo: string,
      transitive: boolean,
    ): Promise<DependantsRead> {
      const query = new URLSearchParams({ repo })
      if (transitive) query.set('transitive', 'true')
      try {
        const answer = await apiFetch<DependantsAnswer>(
          scanUrl(projectId, `/dependants?${query.toString()}`),
        )
        return { ok: true, answer }
      } catch (err) {
        if (err instanceof ApiError && !err.isNetwork && err.status === 409) {
          const body = err.body as {
            scanFirst?: ScanFirstReason
            errors?: { reason?: string }[]
          } | null
          if (body?.scanFirst) {
            const reason =
              body.errors?.map((e) => e.reason ?? '').join('; ') ||
              nestMessages(err.body).join(', ')
            return { ok: false, scanFirst: body.scanFirst, reason }
          }
        }
        throw withReason(err)
      }
    },

    // The dialog closed: a poll still in flight must not fill it again.
    stopReading() {
      reads.cancel()
      this.loading = false
    },
  },
})
