// The projects page's left rail: which projects it lists under which heading, and which one is
// open. Kept free of Vue so the rules are tested on their own.

interface RailProject {
  key: string
  name: string
  status: 'active' | 'archived'
}

export interface ProjectGroups<T extends RailProject> {
  active: T[]
  archived: T[]
}

const byName = (a: RailProject, b: RailProject) =>
  a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })

// Active and archived projects matching `query` (name or key, case-insensitive), each by name.
export function groupProjects<T extends RailProject>(
  projects: T[],
  query: string,
): ProjectGroups<T> {
  const q = query.trim().toLowerCase()
  const hits = projects
    .filter((p) => !q || p.name.toLowerCase().includes(q) || p.key.toLowerCase().includes(q))
    .sort(byName)
  return {
    active: hits.filter((p) => p.status === 'active'),
    archived: hits.filter((p) => p.status === 'archived'),
  }
}

// The key the page opens: the requested one while it exists, else the first project the rail lists.
export function resolveSelection(projects: RailProject[], requested: string | undefined) {
  if (requested && projects.some((p) => p.key === requested)) return requested
  const { active, archived } = groupProjects(projects, '')
  return (active[0] ?? archived[0])?.key ?? null
}
