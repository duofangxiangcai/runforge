import { PROJECT_PATH } from '../core/gitlab/forge-path'
import { cloneModeKey } from './clone-mode'

// A workbench project's repository set (design record 2026-11-04, §4.1): the repositories a ticket
// may change (`write`) and the ones agents may only read (`read`), the anchor the lead run of a
// project ticket works in, the version lines with the branch each repository uses on each, and the
// project's settings for the multi-repo path. Pure: the store reads and writes the rows, the
// service governs the edit; this file holds every rule an edit must keep, so they live in one place.

export type ProjectRepoRole = 'write' | 'read'

// How a research repository is cloned (§6.2); ignored for `write`. A read repository without one is
// cloned `shallow`.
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
  // How many repositories may carry a work order (§4.2). Research repositories never count.
  repoCap: number
  // Whether this deployment takes tickets naming the project (§5.3). Stored only until P5.
  intake: boolean
  // Whether project rules also apply to tickets naming one of the project's repositories (§4.2).
  repoTickets: boolean
  // The bytes the spec station's candidate clones and the research repositories may take together
  // (§6.3), `null` for no budget. The research repositories' last measured sizes must fit in it.
  cloneBudgetBytes: number | null
}

export interface ProjectRepositorySet {
  projectId: number
  key: string
  name: string
  status: 'active' | 'archived'
  settings: ProjectRepositorySettings
  repositories: ProjectRepository[]
  lines: ProjectLine[]
}

export type SetEdit =
  | {
      kind: 'settings'
      repoCap?: number
      intake?: boolean
      repoTickets?: boolean
      cloneBudgetBytes?: number | null
    }
  | {
      kind: 'repository'
      repo: string
      role: ProjectRepoRole
      anchor?: boolean
      note?: string
      clone?: ProjectRepoClone | null
    }
  | { kind: 'detach'; repo: string }
  | { kind: 'line'; line: string; label?: string; refs: Record<string, string> }
  | { kind: 'retire-line'; line: string }

export interface SetEditContext {
  by: string
  at: string
  // An active binding exists for the repository in the newest registry generation.
  bound: (repo: string) => boolean
  // The last size the runner measured for `repo` cloned as `mode` (`cloneModeKey`), `null` when
  // none was. Absent: nothing is measured, and the clone budget refuses nothing.
  measured?: (repo: string, mode: string) => number | null
}

export interface SetEditError {
  field: string
  reason: string
}

export type SetEditResult =
  | { ok: true; set: ProjectRepositorySet }
  | { ok: false; errors: SetEditError[]; notFound?: boolean }

export const DEFAULT_LINE = 'default'
export const REPO_CAP_DEFAULT = 3
// Decision D8: revisited once Pod sizes are measured.
export const REPO_CAP_MAX = 8
export const NOTE_MAX = 500

const LINE_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/
export const SPARSE_PATHS_MAX = 20
export const HISTORY_DAYS_MAX = 3650
// A sparse path is one plain repository path: it is both a sparse-checkout pattern and a pathspec
// (`runner/reference-repos.ts`), so it carries no glob, negation or escape character.
const SPARSE_SEGMENT = /^[A-Za-z0-9._@+-][A-Za-z0-9 ._@+-]*$/
const CLONE_STRATEGIES: ReadonlySet<unknown> = new Set(['shallow', 'partial', 'full'])

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

/** The project's anchor repository, `null` when none is declared. */
export function anchorOf(set: Pick<ProjectRepositorySet, 'repositories'>): string | null {
  return set.repositories.find((r) => r.anchor)?.repo ?? null
}

/** The line a run reads when it names none: the default line. */
export function defaultLineOf(set: Pick<ProjectRepositorySet, 'lines'>): ProjectLine {
  return set.lines.find((l) => l.isDefault) ?? set.lines[0]
}

// A git branch name as `git check-ref-format --branch` would take it, in the subset a person types.
export function validRef(ref: string): boolean {
  return (
    ref.length > 0 &&
    ref.length <= 200 &&
    !/[\s~^:?*[\\]/.test(ref) &&
    !ref.includes('..') &&
    !ref.includes('@{') &&
    !ref.startsWith('/') &&
    !ref.endsWith('/') &&
    !ref.endsWith('.') &&
    !ref.endsWith('.lock') &&
    !ref.startsWith('-')
  )
}

const refuse = (field: string, reason: string, notFound = false): SetEditResult => ({
  ok: false,
  errors: [{ field, reason }],
  ...(notFound ? { notFound: true } : {}),
})

function editSettings(
  set: ProjectRepositorySet,
  e: Extract<SetEdit, { kind: 'settings' }>,
): SetEditResult {
  const repoCap = e.repoCap ?? set.settings.repoCap
  if (!Number.isInteger(repoCap) || repoCap < 1 || repoCap > REPO_CAP_MAX) {
    return refuse('repoCap', `the cap is a whole number from 1 to ${REPO_CAP_MAX}`)
  }
  const cloneBudgetBytes =
    e.cloneBudgetBytes === undefined ? set.settings.cloneBudgetBytes : e.cloneBudgetBytes
  if (
    cloneBudgetBytes !== null &&
    !(Number.isSafeInteger(cloneBudgetBytes) && cloneBudgetBytes > 0)
  ) {
    return refuse(
      'cloneBudgetBytes',
      'the clone budget is a positive whole number of bytes, or none',
    )
  }
  return {
    ok: true,
    set: {
      ...set,
      settings: {
        repoCap,
        intake: e.intake ?? set.settings.intake,
        repoTickets: e.repoTickets ?? set.settings.repoTickets,
        cloneBudgetBytes,
      },
    },
  }
}

/** The clone a read repository is cloned with: its own, else `shallow`. */
export function cloneOfRead(r: Pick<ProjectRepository, 'clone'>): ProjectRepoClone {
  return r.clone ?? { strategy: 'shallow' }
}

/**
 * The research repositories' last measured size in bytes (§6.3): each read repository at the size
 * the runner last measured for its clone strategy; an unmeasured one counts for nothing.
 */
export function measuredResearchBytes(
  set: Pick<ProjectRepositorySet, 'repositories'>,
  measured: (repo: string, mode: string) => number | null,
): number {
  return set.repositories
    .filter((r) => r.role === 'read')
    .reduce((sum, r) => sum + (measured(r.repo, cloneModeKey(cloneOfRead(r))) ?? 0), 0)
}

// The clone budget (§6.3) holds for the set an edit leaves.
function withinBudget(result: SetEditResult, ctx: SetEditContext): SetEditResult {
  if (!result.ok || !ctx.measured) return result
  const budget = result.set.settings.cloneBudgetBytes
  if (budget === null) return result
  const bytes = measuredResearchBytes(result.set, ctx.measured)
  if (bytes <= budget) return result
  return refuse(
    'cloneBudgetBytes',
    `the research repositories took ${bytes} bytes when last measured, more than the clone ` +
      `budget of ${budget} bytes`,
  )
}

// A sparse path without its surrounding blanks and slashes; `null` when it is no plain path.
function sparsePathOf(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const path = raw.trim().replace(/^\/+|\/+$/g, '')
  if (path === '' || path.length > 200) return null
  return path.split('/').every((s) => s !== '.' && s !== '..' && SPARSE_SEGMENT.test(s))
    ? path
    : null
}

function partialOf(raw: ProjectRepoClone): ProjectRepoClone | string {
  if (!Array.isArray(raw.paths) || raw.paths.length === 0) {
    return 'a partial clone needs at least one sparse path'
  }
  if (raw.paths.length > SPARSE_PATHS_MAX) {
    return `a partial clone takes at most ${SPARSE_PATHS_MAX} sparse paths`
  }
  const paths: string[] = []
  for (const p of raw.paths) {
    const path = sparsePathOf(p)
    if (path === null) return `${String(p).trim()} is not a repository path (no glob, "..", or "!")`
    if (paths.includes(path)) return `the sparse path ${path} is named twice`
    paths.push(path)
  }
  const days = raw.historyDays
  if (days !== undefined && !(Number.isInteger(days) && days >= 1 && days <= HISTORY_DAYS_MAX)) {
    return `the history window is a whole number of days from 1 to ${HISTORY_DAYS_MAX}`
  }
  return { strategy: 'partial', paths, ...(days !== undefined ? { historyDays: days } : {}) }
}

function cloneOf(raw: ProjectRepoClone | null | undefined): ProjectRepoClone | null | string {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'object' || !CLONE_STRATEGIES.has(raw.strategy)) {
    return 'the clone strategy is shallow, partial or full'
  }
  if (raw.strategy === 'partial') return partialOf(raw)
  if (raw.paths !== undefined || raw.historyDays !== undefined) {
    return 'only a partial clone takes sparse paths and a history window'
  }
  return { strategy: raw.strategy }
}

function editRepository(
  set: ProjectRepositorySet,
  e: Extract<SetEdit, { kind: 'repository' }>,
  ctx: SetEditContext,
): SetEditResult {
  const repo = e.repo.trim()
  if (!PROJECT_PATH.test(repo)) return refuse('repo', `${repo} is not a forge project path`)
  if (e.role !== 'write' && e.role !== 'read') return refuse('role', 'the role is write or read')
  const existing = set.repositories.find((r) => same(r.repo, repo))
  const anchor = e.anchor ?? existing?.anchor ?? false
  if (anchor && e.role !== 'write') return refuse('anchor', 'the anchor must be a write repository')
  if (e.role === 'write' && !ctx.bound(repo)) {
    return refuse('role', `${repo} has no active forge binding, and a write repository needs one`)
  }
  const note = (e.note ?? existing?.note ?? '').trim()
  if (note.length > NOTE_MAX) return refuse('note', `the note is at most ${NOTE_MAX} characters`)
  const clone =
    e.role === 'read' ? cloneOf(e.clone === undefined ? existing?.clone : e.clone) : null
  if (typeof clone === 'string') return refuse('clone', clone)
  const row: ProjectRepository = {
    repo: existing?.repo ?? repo,
    role: e.role,
    anchor,
    clone,
    note,
    addedBy: existing?.addedBy ?? ctx.by,
    addedAt: existing?.addedAt ?? ctx.at,
  }
  const repositories = existing
    ? set.repositories.map((r) => (r === existing ? row : r))
    : [...set.repositories, row]
  // One anchor per project: marking this one moves it here.
  return {
    ok: true,
    set: {
      ...set,
      repositories: anchor
        ? repositories.map((r) => (r === row ? r : { ...r, anchor: false }))
        : repositories,
    },
  }
}

function detach(set: ProjectRepositorySet, repo: string): SetEditResult {
  const existing = set.repositories.find((r) => same(r.repo, repo.trim()))
  if (!existing) {
    return refuse('repo', `${repo.trim()} is not a repository of this project`, true)
  }
  const lower = existing.repo.toLowerCase()
  return {
    ok: true,
    set: {
      ...set,
      repositories: set.repositories.filter((r) => r !== existing),
      lines: set.lines.map((l) => ({
        ...l,
        refs: Object.fromEntries(Object.entries(l.refs).filter(([r]) => r !== lower)),
      })),
    },
  }
}

function editLine(set: ProjectRepositorySet, e: Extract<SetEdit, { kind: 'line' }>): SetEditResult {
  const name = e.line.trim()
  if (!LINE_NAME.test(name)) {
    return refuse('line', 'a line name is letters, digits, ".", "_", "-" and "/", at most 64')
  }
  const refs: Record<string, string> = {}
  for (const [repo, rawRef] of Object.entries(e.refs ?? {})) {
    const member = set.repositories.find((r) => same(r.repo, repo.trim()))
    if (!member) return refuse('refs', `${repo.trim()} is not a repository of this project`)
    const ref = typeof rawRef === 'string' ? rawRef.trim() : ''
    // An empty ref means the repository has none on this line: the target-ref map then decides.
    if (ref === '') continue
    if (!validRef(ref))
      return refuse('refs', `${ref} is not a valid branch name for ${member.repo}`)
    refs[member.repo.toLowerCase()] = ref
  }
  const existing = set.lines.find((l) => l.line === name)
  const label = (e.label ?? existing?.label ?? name).trim() || name
  if (label.length > 100) return refuse('label', 'the label is at most 100 characters')
  const line: ProjectLine = { line: name, label, isDefault: existing?.isDefault ?? false, refs }
  return {
    ok: true,
    set: {
      ...set,
      lines: existing ? set.lines.map((l) => (l === existing ? line : l)) : [...set.lines, line],
    },
  }
}

function retireLine(set: ProjectRepositorySet, name: string): SetEditResult {
  const existing = set.lines.find((l) => l.line === name.trim())
  if (!existing) return refuse('line', `${name.trim()} is not a line of this project`, true)
  if (existing.isDefault) return refuse('line', 'the default line cannot be retired')
  return { ok: true, set: { ...set, lines: set.lines.filter((l) => l !== existing) } }
}

/**
 * The set after one edit, or why the edit is refused. The anchor freeze (§4.1) is not here: it
 * needs the project's active runs, which the service reads.
 */
export function applySetEdit(
  set: ProjectRepositorySet,
  edit: SetEdit,
  ctx: SetEditContext,
): SetEditResult {
  switch (edit.kind) {
    case 'settings':
      return withinBudget(editSettings(set, edit), ctx)
    case 'repository':
      return withinBudget(editRepository(set, edit, ctx), ctx)
    case 'detach':
      return detach(set, edit.repo)
    case 'line':
      return editLine(set, edit)
    case 'retire-line':
      return retireLine(set, edit.line)
  }
}
