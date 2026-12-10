import type { RelayTicket, TicketProject } from '@/relay/contract'

// Where a ticket's work goes (design record 2026-11-04, §5.1): a repository, or a workbench project
// with one of its version lines. Never both: the server refuses a ticket naming both, so the form
// clears one side whenever the other is chosen, and every write sends the routing it changes as one
// patch.

export interface TicketTarget {
  repo: string
  project: string
  line: string
}

export type TargetMode = 'repo' | 'project'

/** The target a ticket holds, every field a string. */
export function targetOf(t: Pick<RelayTicket, 'repo'> & Partial<RelayTicket>): TicketTarget {
  return { repo: t.repo ?? '', project: t.project ?? '', line: t.line ?? '' }
}

export function modeOf(t: TicketTarget): TargetMode {
  return t.project !== '' ? 'project' : 'repo'
}

/** The target with the other side cleared; the same object when the mode does not change. */
export function withMode(t: TicketTarget, mode: TargetMode): TicketTarget {
  if (modeOf(t) === mode) return t
  return { repo: '', project: '', line: '' }
}

export function linesOf(projects: readonly TicketProject[], key: string): TicketProject['lines'] {
  return projects.find((p) => p.key === key)?.lines ?? []
}

/** A project picked: the repository cleared, the line kept where the new project has it. */
export function withProject(
  t: TicketTarget,
  key: string,
  projects: readonly TicketProject[],
): TicketTarget {
  const keep = linesOf(projects, key).some((l) => l.line === t.line)
  return { repo: '', project: key, line: keep ? t.line : '' }
}

export function withLine(t: TicketTarget, line: string): TicketTarget {
  return { ...t, line }
}

/** Whether the project needs its line named (D6: more than one line). */
export function needsLine(projects: readonly TicketProject[], key: string): boolean {
  return linesOf(projects, key).length > 1
}

/** A target the server takes: a repository, nothing, or a project with a line where it needs one. */
export function isCompleteTarget(t: TicketTarget, projects: readonly TicketProject[]): boolean {
  if (t.project === '') return true
  return !needsLine(projects, t.project) || t.line !== ''
}

/** The project picker's options; the held key first when it is not among them (intake went off). */
export function projectChoices(
  projects: readonly TicketProject[],
  held: string,
): { label: string; value: string }[] {
  const offered = projects.map((p) => ({ label: `${p.name} (${p.key})`, value: p.key }))
  return held && !projects.some((p) => p.key === held)
    ? [{ label: held, value: held }, ...offered]
    : offered
}

/** The routing fields that differ, as one patch. */
export function targetPatch(stored: TicketTarget, next: TicketTarget): Partial<TicketTarget> {
  const out: Partial<TicketTarget> = {}
  for (const f of ['repo', 'project', 'line'] as const) {
    if (stored[f] !== next[f]) out[f] = next[f]
  }
  return out
}
