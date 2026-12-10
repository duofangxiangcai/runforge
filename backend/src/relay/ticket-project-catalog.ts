import { defaultLineOf, type ProjectRepositorySet } from '../projects/project-repository-set'
import type { ProjectRepositorySetStore } from '../projects/project-repository-set.store'
import type { TicketProject, TicketProjectCatalog } from './ticket-routing'

// The workbench projects as the ticket checks and the ticket form see them (design record
// 2026-11-04, §5.1): the repository-set store read by key, and the projects with intake on.
function toTicketProject(set: ProjectRepositorySet): TicketProject {
  const first = defaultLineOf(set)
  const lines = [first, ...set.lines.filter((l) => l !== first)]
  return {
    key: set.key,
    name: set.name,
    intake: set.settings.intake,
    lines: lines.map((l) => ({ line: l.line, label: l.label })),
  }
}

export function ticketProjectCatalog(
  store: Pick<ProjectRepositorySetStore, 'findActiveByKey' | 'listIntakeSets'>,
): TicketProjectCatalog {
  return {
    find: async (key) => {
      const set = await store.findActiveByKey(key.trim())
      return set ? toTicketProject(set) : null
    },
    listIntake: async () => (await store.listIntakeSets()).map(toTicketProject),
  }
}
