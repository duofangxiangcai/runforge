import { defineStore } from 'pinia'
import { ApiError, apiFetch, nestMessages, type ApiFetchOptions } from '@/api'
import { createRequestSequence, surfaced } from '@/utils/asyncGuard'

export interface Project {
  id: number
  key: string
  name: string
  description: string
  status: 'active' | 'archived'
  createdAt: string
  createdBy: string
}

export interface ProjectMember {
  projectId: number
  userId: number
  name: string
  email: string
  role: string
  addedAt: string
  addedBy: string
}

export interface ProjectInput {
  key: string
  name: string
  description: string
}

// What a copy of a project is given (addendum 2026-11-05, E7); the rest comes from the source.
export type ProjectCopyInput = Pick<ProjectInput, 'key' | 'name'>

// A project's repository set (design record 2026-11-04, §4.1), hand-mirrored from
// backend/src/projects/project-repository-set.ts and
// backend/src/workflow/project-sets/project-repository-set.service.ts.
export type ProjectRepoRole = 'write' | 'read'

// How a read repository is cloned into the agent Pods (design record 2026-11-04, §6.2).
export interface ProjectRepoClone {
  strategy: 'shallow' | 'partial' | 'full'
  paths?: string[]
  historyDays?: number
}

export interface ProjectRepository {
  repo: string
  role: ProjectRepoRole
  anchor: boolean
  clone: ProjectRepoClone | null
  note: string
  addedBy: string
  addedAt: string
}

export interface ProjectLine {
  line: string
  label: string
  isDefault: boolean
  // The branch each repository uses on this line, keyed by the repository in lower case.
  refs: Record<string, string>
}

export interface ProjectRepositorySettings {
  repoCap: number
  intake: boolean
  repoTickets: boolean
  // The bytes the spec station's candidate clones and the research repositories may take
  // together (§6.3), `null` for no budget.
  cloneBudgetBytes?: number | null
}

// The runner's last measured size of a repository's clone, per clone mode (§6.3).
export interface RepositoryCloneSize {
  repo: string
  mode: string
  bytes: number
  measuredAt: string
}

export interface LeadRunRef {
  id: number
  ticketRef: string
  repo: string
  station: string
}

export interface ProjectRepositorySetView {
  set: {
    projectId: number
    key: string
    name: string
    status: 'active' | 'archived'
    settings: ProjectRepositorySettings
    repositories: ProjectRepository[]
    lines: ProjectLine[]
  }
  anchor: string | null
  repositories: (ProjectRepository & { bound: boolean })[]
  anchorFreeze: { held: boolean; runs: LeadRunRef[] }
  // Absent from a backend older than the research clones.
  cloneSizes?: RepositoryCloneSize[]
  researchBytes?: number
  limits?: { scratchSizeLimit: string; ephemeralStorageLimit: string } | null
  // Whether ticket claims are on (design record 2026-11-04, §5.3): without them a project takes no
  // tickets, and intake cannot be turned on. Absent from an older backend, null when not reported.
  ticketClaims?: boolean | null
}

export interface ProjectRepositoryInput {
  repo: string
  role: ProjectRepoRole
  anchor?: boolean
  note?: string
  clone?: ProjectRepoClone | null
}

export interface ProjectLineInput {
  line: string
  label?: string
  refs: Record<string, string>
}

// What one repository of a bulk add came to (addendum 2026-11-05, E6): added to the set, its role
// changed, skipped as a member with that role already, or refused by the set's rules with why.
export interface RepositoryAddOutcome {
  repo: string
  role: ProjectRepoRole
  outcome: 'added' | 'changed' | 'skipped' | 'refused'
  errors?: { field: string; reason: string }[]
}

// One GitLab namespace's projects (addendum 2026-11-05, E6), each with its role when it is in the
// set already. `listing` is `ok`, why GitLab could not list it, or `not-configured`.
export interface NamespaceProjects {
  namespace: string
  subgroups: boolean
  listing: string
  truncated: boolean
  projects: { path: string; member: ProjectRepoRole | null }[]
}

// The most repositories one bulk add takes, the same as the backend's `MAX_BULK_REPOSITORIES`.
export const MAX_BULK_REPOSITORIES = 300

// The cap's upper bound (decision D8), the same as the backend's `REPO_CAP_MAX`.
export const REPO_CAP_MAX = 8

// A refused edit of the set: the field the rule names, and for the anchor freeze the lead runs
// that hold the anchor, so the page can name them.
export class ProjectSetRefusal extends Error {
  constructor(
    message: string,
    readonly errors: { field: string; reason: string }[],
    readonly runs: LeadRunRef[],
  ) {
    super(message)
    this.name = 'ProjectSetRefusal'
  }
}

/** Why an edit of the set failed: the refusal's reasons, else the error's message. */
export function refusalReason(e: unknown): string {
  if (e instanceof ProjectSetRefusal) return e.errors.map((x) => x.reason).join('; ') || e.message
  return e instanceof Error ? e.message : String(e)
}

interface ProjectsState {
  projects: Project[]
  members: ProjectMember[]
  // The project whose members were last asked for: a write's answer for any other project is not
  // the list on screen any more.
  membersProjectId: number | null
  loading: boolean
  membersLoading: boolean
  error: string | null
  repositorySet: ProjectRepositorySetView | null
  setLoading: boolean
  setError: string | null
}

// Thin authed JSON client. Surfaces the backend's error message (Nest puts it in `message`, sometimes
// an array) so the view can toast something meaningful (e.g. a 403 or a duplicate-key 409).
async function http<T>(url: string, init?: ApiFetchOptions): Promise<T> {
  try {
    return await apiFetch<T>(url, init)
  } catch (err) {
    if (!(err instanceof ApiError) || err.isNetwork) throw err
    const reasons = nestMessages(err.body)
    throw err.withMessage(reasons.length ? reasons.join(', ') : `Request failed (${err.status})`)
  }
}

// A write under /repository-set answers the set; a refusal carries the rule's errors and, for the
// anchor freeze, the runs that hold the anchor.
async function setHttp<T = ProjectRepositorySetView>(
  url: string,
  init: ApiFetchOptions,
): Promise<T> {
  try {
    return await apiFetch<T>(url, init)
  } catch (err) {
    if (!(err instanceof ApiError) || err.isNetwork) throw err
    const body = err.body as { errors?: unknown; runs?: unknown } | null
    const reasons = nestMessages(err.body)
    const message = reasons.length ? reasons.join(', ') : `Request failed (${err.status})`
    if (Array.isArray(body?.errors)) {
      throw new ProjectSetRefusal(
        message,
        body.errors as ProjectSetRefusal['errors'],
        Array.isArray(body.runs) ? (body.runs as LeadRunRef[]) : [],
      )
    }
    throw err.withMessage(message)
  }
}

const setRequests = createRequestSequence()
const setUrl = (id: number, path = '') => `/api/projects/${id}/repository-set${path}`

// `members` holds one project's list. Opening a second project's members before the first read
// answers must not let that slower answer land over the newer one.
const memberRequests = createRequestSequence()

export const useProjectsStore = defineStore('projects', {
  state: (): ProjectsState => ({
    projects: [],
    members: [],
    membersProjectId: null,
    loading: false,
    membersLoading: false,
    error: null,
    repositorySet: null,
    setLoading: false,
    setError: null,
  }),

  actions: {
    async load() {
      this.loading = true
      this.error = null
      try {
        this.projects = await http<Project[]>('/api/projects')
      } catch (e) {
        this.error = e instanceof Error ? e.message : 'Failed to load projects'
      } finally {
        this.loading = false
      }
    },

    // The five writes and the member read all rejected into whatever called them, and `error` --
    // the slot `load()` fills and the page renders -- stayed null through every one of them. The
    // rejection still propagates, because ProjectsView toasts it from its own `catch` and keeps the
    // dialog open on it; what changes is that the store now records what happened as well, so a
    // caller that does NOT catch (a future one, or `openMembers`'s `Promise.all`) is not the only
    // thing between a failed write and silence.
    async create(input: ProjectInput) {
      await surfaced(
        async () => {
          await http('/api/projects', { method: 'POST', body: input })
          await this.load()
        },
        'Failed to create the project',
        (message) => (this.error = message),
      )
    },

    // A copy of a project (addendum 2026-11-05, E7): a new project under its own key and name with
    // the source's repository set, intake off and the caller as its only member. Answers the copy,
    // so the page can open it; a refusal (a taken key, a source gone) rejects into the dialog.
    async copy(sourceId: number, input: ProjectCopyInput): Promise<Project> {
      return surfaced(
        async () => {
          const copy = await http<Project>(`/api/projects/${sourceId}/copy`, {
            method: 'POST',
            body: input,
          })
          await this.load()
          return copy
        },
        'Failed to copy the project',
        (message) => (this.error = message),
      )
    },

    async update(id: number, input: ProjectInput) {
      await surfaced(
        async () => {
          await http(`/api/projects/${id}`, { method: 'PUT', body: input })
          await this.load()
        },
        'Failed to update the project',
        (message) => (this.error = message),
      )
    },

    async archive(id: number) {
      await surfaced(
        async () => {
          await http(`/api/projects/${id}`, { method: 'DELETE' })
          await this.load()
        },
        'Failed to archive the project',
        (message) => (this.error = message),
      )
    },

    async loadMembers(projectId: number) {
      const token = memberRequests.begin()
      this.membersProjectId = projectId
      this.membersLoading = true
      try {
        // Deliberately assigned only on success, as before: `members` keeps the previous project's
        // list on a failed read, which is exactly why the failure has to say so somewhere.
        const members = await surfaced(
          () => http<ProjectMember[]>(`/api/projects/${projectId}/members`),
          'Failed to load the project members',
          (message) => {
            if (memberRequests.isCurrent(token)) this.error = message
          },
        )
        if (memberRequests.isCurrent(token)) this.members = members
      } finally {
        if (memberRequests.isCurrent(token)) this.membersLoading = false
      }
    },

    async addMember(projectId: number, userId: number) {
      const members = await surfaced(
        () =>
          http<ProjectMember[]>(`/api/projects/${projectId}/members`, {
            method: 'POST',
            body: { userId },
          }),
        'Failed to add the member',
        (message) => (this.error = message),
      )
      if (this.membersProjectId === projectId) this.members = members
    },

    // One project's repository set. Opening a second project before the first read answers must
    // not let the slower answer land over the newer one.
    async loadRepositorySet(projectId: number) {
      const token = setRequests.begin()
      this.setLoading = true
      this.setError = null
      try {
        const view = await http<ProjectRepositorySetView>(setUrl(projectId))
        if (setRequests.isCurrent(token)) this.repositorySet = view
      } catch (e) {
        if (setRequests.isCurrent(token)) {
          this.repositorySet = null
          this.setError = e instanceof Error ? e.message : 'Failed to load the repository set'
        }
      } finally {
        if (setRequests.isCurrent(token)) this.setLoading = false
      }
    },

    // The five writes reject into the page, which shows the refusal beside the control the person
    // used; the answered set replaces the one shown.
    async writeSettings(projectId: number, body: Partial<ProjectRepositorySettings>) {
      await this.editSet(projectId, 'PUT', '/settings', body)
    },
    async writeRepository(projectId: number, body: ProjectRepositoryInput) {
      await this.editSet(projectId, 'POST', '/repositories', body)
    },
    async detachRepository(projectId: number, body: { repo: string }) {
      await this.editSet(projectId, 'POST', '/repositories/detach', body)
    },
    async writeLine(projectId: number, body: ProjectLineInput) {
      await this.editSet(projectId, 'POST', '/lines', body)
    },
    async retireLine(projectId: number, body: { line: string }) {
      await this.editSet(projectId, 'POST', '/lines/retire', body)
    },

    // The projects of one GitLab namespace, for the bulk add (addendum 2026-11-05, E6): direct
    // projects only, its subgroups' too when asked. Read on demand, not kept in the store.
    async listNamespaceProjects(
      projectId: number,
      namespace: string,
      subgroups: boolean,
    ): Promise<NamespaceProjects> {
      const query = new URLSearchParams({ namespace })
      if (subgroups) query.set('subgroups', 'true')
      return http<NamespaceProjects>(setUrl(projectId, `/namespace-projects?${query.toString()}`))
    },

    // Many repositories with one role (addendum 2026-11-05, E6): each answered on its own, and the
    // answered set replaces the one shown. A refusal of the whole request rejects into the page.
    async bulkAddRepositories(
      projectId: number,
      body: { repos: string[]; role: ProjectRepoRole },
    ): Promise<RepositoryAddOutcome[]> {
      const token = setRequests.begin()
      const out = await surfaced(
        () =>
          setHttp<{ results: RepositoryAddOutcome[]; view: ProjectRepositorySetView }>(
            setUrl(projectId, '/repositories/bulk'),
            { method: 'POST', body },
          ),
        'Failed to change the repository set',
        (message) => {
          if (setRequests.isCurrent(token)) this.setError = message
        },
      )
      if (setRequests.isCurrent(token)) {
        this.repositorySet = out.view
        this.setError = null
      }
      return out.results
    },

    async editSet(projectId: number, method: 'PUT' | 'POST', path: string, body: object) {
      const token = setRequests.begin()
      const view = await surfaced(
        () => setHttp(setUrl(projectId, path), { method, body }),
        'Failed to change the repository set',
        (message) => {
          if (setRequests.isCurrent(token)) this.setError = message
        },
      )
      if (setRequests.isCurrent(token)) {
        this.repositorySet = view
        this.setError = null
      }
    },

    async removeMember(projectId: number, userId: number) {
      await surfaced(
        async () => {
          await http(`/api/projects/${projectId}/members/${userId}`, { method: 'DELETE' })
          if (this.membersProjectId === projectId) await this.loadMembers(projectId)
        },
        'Failed to remove the member',
        (message) => (this.error = message),
      )
    },
  },
})
