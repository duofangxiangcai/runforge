import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common'
import { AuditStore } from '../core/audit/audit.store'
import { ACCESS_KEY } from '../core/governance/access.decorator'
import { AuthService } from '../core/governance/auth.service'
import { GovernanceService } from '../core/governance/governance.service'
import { ProjectsController } from './projects.controller'
import type { ProjectsRepo } from './projects.repo'
import type { Project } from './project.model'

const ADMIN = 'Bearer tok-admin'
const DEV = 'Bearer tok-wang'

function project(over: Partial<Project> = {}): Project {
  return {
    id: 1,
    key: 'k',
    name: 'n',
    description: '',
    status: 'active',
    createdAt: '2026-06-17T00:00:00.000Z',
    createdBy: 'admin',
    ...over,
  }
}

describe('ProjectsController', () => {
  let controller: ProjectsController
  let audit: AuditStore
  let auth: AuthService
  let repo: jest.Mocked<ProjectsRepo>

  beforeEach(async () => {
    auth = new AuthService()
    auth.register('tok-admin', { username: 'admin', role: 'Admin', side: 'DE' })
    auth.register('tok-wang', { username: 'wang', role: 'CN Developer', side: 'CN' })

    audit = new AuditStore()
    const governance = new GovernanceService(audit)

    repo = {
      ensureTables: jest.fn(async () => {}),
      listAll: jest.fn(async () => [project({ id: 1 })]),
      listForUser: jest.fn(async () => [project({ id: 2, key: 'mine' })]),
      getById: jest.fn(async () => project()),
      findByKey: jest.fn(async () => null),
      create: jest.fn(async (input, createdBy) =>
        project({ key: input.key, name: input.name, createdBy }),
      ),
      update: jest.fn(async (id, input) => project({ id, name: input.name })),
      archive: jest.fn(async () => true),
      listMembers: jest.fn(async () => []),
      addMember: jest.fn(async () => 'added'),
      removeMember: jest.fn(async () => true),
      isMember: jest.fn(async () => false),
      userExists: jest.fn(async () => true),
    } as unknown as jest.Mocked<ProjectsRepo>

    controller = new ProjectsController(auth, governance, repo, {
      ensureTables: jest.fn(async () => {}),
    } as never)
    await controller.onApplicationBootstrap()
  })

  it('list: admin sees all, dev sees only own', async () => {
    expect(await controller.list(ADMIN)).toEqual([project({ id: 1 })])
    expect(repo.listAll).toHaveBeenCalled()
    expect(audit.list().map((a) => a.action)).toContain('project.list')
    const mine = await controller.list(DEV)
    expect(mine[0].id).toBe(2)
    expect(repo.listForUser).toHaveBeenCalled()
  })

  it('list: unauthenticated → 401', async () => {
    await expect(controller.list(undefined)).rejects.toThrow('Authentication required')
  })

  it('create: admin creates and audits project.create', async () => {
    const created = await controller.create({ key: 'p1', name: 'Proj 1', description: '' }, ADMIN)
    expect(created.key).toBe('p1')
    expect(audit.list().map((a) => a.action)).toContain('project.create')
  })

  it('create: blank key/name → 400', async () => {
    await expect(
      controller.create({ key: ' ', name: 'x', description: '' }, ADMIN),
    ).rejects.toThrow()
    await expect(
      controller.create({ key: 'x', name: ' ', description: '' }, ADMIN),
    ).rejects.toThrow()
  })

  // The body is untyped at runtime: a number used to reach `.trim()` and answer 500.
  it.each([
    [{ key: 123, name: 'n' }, 'key must be a string'],
    [{ key: 'k', name: ['n'] }, 'name must be a string'],
    [{ key: 'k', name: 'n', description: {} }, 'description must be a string'],
  ])('create: a non-string field → 400 (%j)', async (body, message) => {
    await expect(controller.create(body as never, ADMIN)).rejects.toThrow(message)
    expect(repo.create).not.toHaveBeenCalled()
  })

  it('create: duplicate key → 409', async () => {
    repo.findByKey.mockResolvedValueOnce(project({ key: 'dup' }))
    await expect(
      controller.create({ key: 'dup', name: 'x', description: '' }, ADMIN),
    ).rejects.toThrow('already exists')
  })

  it('update: missing project → 404', async () => {
    repo.update.mockResolvedValueOnce(null)
    await expect(
      controller.update(99, { key: 'k', name: 'n', description: '' }, ADMIN),
    ).rejects.toThrow('not found')
  })

  // The key is immutable (design record 2026-11-04, §4.1): a body naming another key is refused,
  // the same key or none at all updates the name and the description only.
  it('update: another key → 400, and nothing is written', async () => {
    repo.getById.mockResolvedValueOnce(project({ id: 1, key: 'k' }))
    await expect(
      controller.update(1, { key: 'other', name: 'n', description: '' }, ADMIN),
    ).rejects.toThrow('the project key cannot be changed')
    expect(repo.update).not.toHaveBeenCalled()
  })

  it('update: the same key or no key updates name and description only', async () => {
    await controller.update(1, { key: 'k', name: 'n2', description: 'd' }, ADMIN)
    expect(repo.update).toHaveBeenLastCalledWith(1, { name: 'n2', description: 'd' })
    await controller.update(1, { name: 'n3' } as never, ADMIN)
    expect(repo.update).toHaveBeenLastCalledWith(1, { name: 'n3', description: '' })
    expect(audit.list().map((a) => a.action)).toContain('project.update')
  })

  it('archive: admin archives and audits project.archive', async () => {
    await controller.archive(1, ADMIN)
    expect(repo.archive).toHaveBeenCalledWith(1)
    expect(audit.list().map((a) => a.action)).toContain('project.archive')
  })

  it('archive: missing project → 404', async () => {
    repo.archive.mockResolvedValueOnce(false)
    await expect(controller.archive(7, ADMIN)).rejects.toThrow('not found')
  })

  it('members: admin lists members and audits project.members.list', async () => {
    repo.listMembers.mockResolvedValueOnce([
      {
        projectId: 1,
        userId: 5,
        name: 'L. Wang',
        email: 'wang@de.example.com',
        role: 'CN Developer',
        addedAt: '2026-06-17T00:00:00.000Z',
        addedBy: 'admin',
      },
    ])
    const members = await controller.members(1, ADMIN)
    expect(members).toHaveLength(1)
    expect(audit.list().map((a) => a.action)).toContain('project.members.list')
  })

  it('members: non-member dev → 403', async () => {
    repo.isMember.mockResolvedValueOnce(false)
    await expect(controller.members(1, DEV)).rejects.toThrow('Not a member')
  })

  it('members: member dev → allowed', async () => {
    repo.isMember.mockResolvedValueOnce(true)
    await expect(controller.members(1, DEV)).resolves.toBeDefined()
  })

  it('addMember: archived project → 404', async () => {
    repo.getById.mockResolvedValueOnce(project({ status: 'archived' }))
    await expect(controller.addMember(1, { userId: 5 }, ADMIN)).rejects.toThrow('not found')
  })

  it('addMember: missing/invalid userId → 400', async () => {
    await expect(controller.addMember(1, {}, ADMIN)).rejects.toThrow('userId')
  })

  it('addMember: unknown user → 404', async () => {
    repo.userExists.mockResolvedValueOnce(false)
    await expect(controller.addMember(1, { userId: 999 }, ADMIN)).rejects.toThrow('not found')
  })

  it('addMember: admin adds and audits project.member.add', async () => {
    await controller.addMember(1, { userId: 5 }, ADMIN)
    expect(repo.addMember).toHaveBeenCalledWith(1, 5, 'admin')
    expect(audit.list().map((a) => a.action)).toContain('project.member.add')
  })

  it('removeMember: admin revokes and audits project.member.revoke', async () => {
    await controller.removeMember(1, 5, ADMIN)
    expect(repo.removeMember).toHaveBeenCalledWith(1, 5)
    expect(audit.list().map((a) => a.action)).toContain('project.member.revoke')
  })

  it('removeMember: not a member → 404', async () => {
    repo.removeMember.mockResolvedValueOnce(false)
    await expect(controller.removeMember(1, 5, ADMIN)).rejects.toThrow('not in project')
  })
})

// Addendum 2026-11-05 "entering many repositories", E7: copy a project. The rows the copy takes
// and leaves (intake off, the copying admin as the only member) are ProjectsRepo.copy's, pinned
// in projects.repo.spec.ts and projects.repo.pg.spec.ts; the controller validates, governs and
// maps the outcome.
describe('ProjectsController.copy', () => {
  let controller: ProjectsController
  let audit: AuditStore
  let repo: jest.Mocked<ProjectsRepo>

  beforeEach(async () => {
    const auth = new AuthService()
    auth.register('tok-admin', { username: 'admin', role: 'Admin', side: 'DE' })
    audit = new AuditStore()
    repo = {
      ensureTables: jest.fn(async () => {}),
      copy: jest.fn(async (_source: number, input: { key: string; name: string }) => ({
        project: project({ id: 8, key: input.key, name: input.name }),
        readRepositories: ['workbench-demo/legacy'],
      })),
    } as unknown as jest.Mocked<ProjectsRepo>
    controller = new ProjectsController(auth, new GovernanceService(audit), repo, {
      ensureTables: jest.fn(async () => {}),
    } as never)
    await controller.onApplicationBootstrap()
  })

  const copies = () => audit.list().filter((a) => a.action === 'project.copy')

  it('is admin only', () => {
    const fn = ProjectsController.prototype.copy
    expect(Reflect.getMetadata(ACCESS_KEY, fn)).toMatchObject({ policy: 'admin' })
  })

  // The copy puts the source's read repositories into another project (§6.4), so the audit row
  // names them beside the source and the copy.
  it('copies the source under the new key and name for the caller, as one audited write', async () => {
    const out = await controller.copy(3, { key: ' p-copy ', name: ' P (copy) ' }, ADMIN)
    expect(out).toMatchObject({ id: 8, key: 'p-copy', name: 'P (copy)' })
    expect(repo.copy).toHaveBeenCalledTimes(1)
    expect(repo.copy).toHaveBeenCalledWith(
      3,
      { key: 'p-copy', name: 'P (copy)' },
      expect.objectContaining({ username: 'admin' }),
    )
    expect(copies()).toEqual([
      expect.objectContaining({
        actor: 'admin',
        target: '3:p-copy',
        outcome: 'ok',
        detail: { source: 3, project: 8, readRepositories: ['workbench-demo/legacy'] },
      }),
    ])
  })

  it.each([
    [{ key: ' ', name: 'n' }, 'key is required'],
    [{ key: 'k', name: '' }, 'name is required'],
    [{ name: 'n' }, 'key is required'],
    [{ key: 7, name: 'n' }, 'key: must be a string'],
    [{ key: 'k', name: ['n'] }, 'name: must be a string'],
    ['k', '(body): Invalid input: expected object, received string'],
  ])('refuses %j with 400 before anything is written', async (body, message) => {
    const err = await controller.copy(3, body as never, ADMIN).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(BadRequestException)
    expect((err as Error).message).toBe(message)
    expect(repo.copy).not.toHaveBeenCalled()
  })

  it('answers 404 for a source that does not exist or is archived, audited as an error', async () => {
    repo.copy.mockResolvedValueOnce(null)
    await expect(controller.copy(99, { key: 'k2', name: 'n' }, ADMIN)).rejects.toThrow(
      NotFoundException,
    )
    expect(copies()).toEqual([expect.objectContaining({ outcome: 'error' })])
  })

  it('answers 409 for a key that is taken, audited as an error', async () => {
    repo.copy.mockRejectedValueOnce(new ConflictException('Project key already exists: dup'))
    await expect(controller.copy(3, { key: 'dup', name: 'n' }, ADMIN)).rejects.toThrow(
      ConflictException,
    )
    expect(copies()).toEqual([expect.objectContaining({ outcome: 'error' })])
  })
})
