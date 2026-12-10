// How a read repository is cloned, and the key its measured size is stored under. RNR clones by it.

// How far back the partial strategy reaches when the project names no window.
export const DEFAULT_HISTORY_DAYS = 365

export type CloneStrategy = 'shallow' | 'partial' | 'full'

export interface ReferenceClone {
  strategy: CloneStrategy
  // The sparse paths of `partial`: repository-relative directories or files.
  paths?: string[]
  // The history window of `partial`, in days.
  historyDays?: number
}

const trimPath = (p: string): string => p.trim().replace(/^\/+/, '').replace(/\/+$/, '')

/** The strategy, and for `partial` the window and the sorted paths: same configuration, same key. */
export function cloneModeKey(clone: ReferenceClone): string {
  if (clone.strategy !== 'partial') return clone.strategy
  const paths = (clone.paths ?? []).map(trimPath).sort()
  return `partial:${clone.historyDays ?? DEFAULT_HISTORY_DAYS}:${paths.join(',')}`
}
