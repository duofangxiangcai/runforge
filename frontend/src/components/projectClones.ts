import type { ProjectRepoClone, ProjectRepositorySetView } from '@/stores/projects'

// The pure half of the project page's research clone section (design record 2026-11-04, §6.2 and
// §6.3): which clone each read repository gets, the size the runner last measured for it, and the
// clone input the dialog sends. Kept apart from the SFC so the rules are specced without Ui.

// The backend's default window (`DEFAULT_HISTORY_DAYS`, `runner/reference-repos.ts`).
export const DEFAULT_HISTORY_DAYS = 365

const trimPath = (p: string): string => p.trim().replace(/^\/+/, '').replace(/\/+$/, '')

/** The backend's `cloneModeKey`: a size is shown only for the clone it was measured with. */
export function cloneModeKey(clone: ProjectRepoClone | null): string {
  if (!clone || clone.strategy !== 'partial') return clone?.strategy ?? 'shallow'
  const paths = (clone.paths ?? []).map(trimPath).sort()
  return `partial:${clone.historyDays ?? DEFAULT_HISTORY_DAYS}:${paths.join(',')}`
}

// Type alias, not an interface: Ui's row type carries an index signature.
export type ResearchRow = {
  repo: string
  clone: ProjectRepoClone
  measured: { bytes: number; measuredAt: string } | null
}

/** Each read repository, its clone (`shallow` when none is set) and its last measured size. */
export function researchRows(view: ProjectRepositorySetView): ResearchRow[] {
  return view.repositories
    .filter((r) => r.role === 'read')
    .map((r) => {
      const mode = cloneModeKey(r.clone)
      const size = (view.cloneSizes ?? []).find(
        (s) => s.repo.toLowerCase() === r.repo.toLowerCase() && s.mode === mode,
      )
      return {
        repo: r.repo,
        clone: r.clone ?? { strategy: 'shallow' },
        measured: size ? { bytes: size.bytes, measuredAt: size.measuredAt } : null,
      }
    })
}

const UNITS = ['KiB', 'MiB', 'GiB', 'TiB']

/** A size in binary units, as Kubernetes quantities are written (`10Gi`). */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(1)} ${UNITS[unit]}`
}

const MIB = 1024 * 1024

/** The budget in whole MiB for the input, `null` for none. */
export function mibOf(bytes: number | null): number | null {
  return bytes === null ? null : Math.round(bytes / MIB)
}

export const bytesOfMib = (mib: number): number => Math.round(mib * MIB)

/** The sparse paths as typed: one per line or comma, blanks dropped. */
export function pathsFromText(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((p) => p.trim())
    .filter((p) => p !== '')
}

/** What the clone dialog sends: paths and a window for `partial` only, as the server requires. */
export function cloneInputOf(form: {
  strategy: ProjectRepoClone['strategy']
  pathsText: string
  historyDays: number | null | undefined
}): ProjectRepoClone {
  if (form.strategy !== 'partial') return { strategy: form.strategy }
  return {
    strategy: 'partial',
    paths: pathsFromText(form.pathsText),
    ...(form.historyDays != null ? { historyDays: form.historyDays } : {}),
  }
}
