import { DEFAULT_LINE, REPO_CAP_DEFAULT, type ProjectRepositorySet } from './project-repository-set'

/**
 * A project's repository set as a new project has it (test helper): the default settings, no
 * repository and the default line, the state `ProjectsRepo.create` and the store's DDL give a new
 * project row. Specs build sets from it through `applySetEdit`; no production module needs one.
 */
export function emptySet(
  project: Pick<ProjectRepositorySet, 'projectId' | 'key' | 'name' | 'status'>,
): ProjectRepositorySet {
  return {
    ...project,
    settings: {
      repoCap: REPO_CAP_DEFAULT,
      intake: false,
      repoTickets: false,
      cloneBudgetBytes: null,
    },
    repositories: [],
    lines: [{ line: DEFAULT_LINE, label: 'Default', isDefault: true, refs: {} }],
  }
}
