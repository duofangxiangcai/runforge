import type { ProjectRepositorySet } from '../projects/project-repository-set'
import { ticketProjectCatalog } from './ticket-project-catalog'

const SET: ProjectRepositorySet = {
  projectId: 4,
  key: 'WEB',
  name: 'SampleApp',
  status: 'active',
  settings: { repoCap: 3, intake: true, repoTickets: false, cloneBudgetBytes: null },
  repositories: [],
  lines: [
    { line: 'default', label: 'Default', isDefault: true, refs: {} },
    { line: 'v5', label: 'Version 5', isDefault: false, refs: {} },
  ],
}

// The ticket checks and the form's picker read the workbench projects through this one adapter over
// the repository-set store (design record 2026-11-04, §5.1).
describe('ticketProjectCatalog', () => {
  it('finds a project by key with its lines, the default first', async () => {
    const store = { findActiveByKey: jest.fn(async () => SET), listIntakeSets: jest.fn() }
    await expect(ticketProjectCatalog(store).find(' WEB ')).resolves.toEqual({
      key: 'WEB',
      name: 'SampleApp',
      intake: true,
      lines: [
        { line: 'default', label: 'Default' },
        { line: 'v5', label: 'Version 5' },
      ],
    })
    expect(store.findActiveByKey).toHaveBeenCalledWith('WEB')
  })

  it('answers null for no project and lists the ones taking tickets', async () => {
    const store = { findActiveByKey: jest.fn(async () => null), listIntakeSets: async () => [SET] }
    const catalog = ticketProjectCatalog(store)
    await expect(catalog.find('X')).resolves.toBeNull()
    await expect(catalog.listIntake!()).resolves.toMatchObject([{ key: 'WEB', intake: true }])
  })
})
