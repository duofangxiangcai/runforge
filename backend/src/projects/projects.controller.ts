import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  NotFoundException,
  type OnApplicationBootstrap,
  Optional,
  Param,
  ParseIntPipe,
  Post,
  Put,
} from '@nestjs/common'
import { z } from 'zod'
import { AuthService } from '../core/governance/auth.service'
import { GovernanceService } from '../core/governance/governance.service'
import { ADMIN_ROLE } from '../core/governance/demo-accounts'
import type { Identity } from '../core/governance/identity'
import type {
  Project,
  ProjectCopy,
  ProjectCopyInput,
  ProjectInput,
  ProjectMember,
  ProjectUpdate,
} from './project.model'
import { ProjectsRepo } from './projects.repo'
import { ProjectRepositorySetStore } from './project-repository-set.store'
import { UsersService } from '../users/users.service'
import { Access } from '../core/governance/access.decorator'
import { parseBody } from '../core/http/zod-validation.pipe'

// A copy's body: a key and a name, each a string where given. What they must further be (named,
// and not blank once trimmed, as a created project's) is `validateInput`'s, in its own words.
const CopyBody = z.object({
  key: z.string({ error: 'must be a string' }).optional(),
  name: z.string({ error: 'must be a string' }).optional(),
})

// The projects REST BFF (DESIGN 2026-06-17). Every request authenticates at the front of the
// governance envelope and rides GovernanceService.govern() so each read/write is audited. Project
// management is Admin-only; deletion is soft-archive (the governance layer forbids destructive writes).
@Controller('projects')
export class ProjectsController implements OnApplicationBootstrap {
  constructor(
    private readonly auth: AuthService,
    private readonly governance: GovernanceService,
    private readonly repo: ProjectsRepo,
    private readonly users: UsersService,
    // Optional for the hand-built controllers of the specs; the module always provides it.
    @Optional() private readonly sets?: ProjectRepositorySetStore,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    // project_member FK-references users, and `users` belongs to UsersService.
    //
    // MEASURED, not assumed: what actually orders the two is ProjectsModule importing UsersModule —
    // Nest bootstraps a dependency module's providers before the importer's controllers, so
    // UsersService has already created the table by the time we get here. Deleting THIS line alone
    // leaves the virgin-database spec green; deleting the module import turns it red.
    //
    // Kept anyway, and this is the reason: without an injected UsersService the import looks unused,
    // and a future cleanup would drop it and silently restore the `42P01` boot crash. The call is
    // idempotent, so its only cost is one `create table if not exists`.
    await this.users.ensureTables()
    await this.repo.ensureTables()
    // The repository set's tables and the project's three new columns (design record 2026-11-04,
    // §4.1) reference `project`, so they come after it.
    await this.sets?.ensureTables()
    this.governance.registerWrite(
      'project.create',
      'project.update',
      'project.archive',
      'project.member.add',
      'project.member.revoke',
      'project.copy',
    )
  }

  // Admin sees every active project; everyone else sees only the projects they belong to.
  @Get()
  async list(@Headers('authorization') authorization?: string): Promise<Project[]> {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    return this.governance.govern({ identity, action: 'project.list' }, () =>
      this.isAdmin(identity) ? this.repo.listAll() : this.repo.listForUser(identity),
    )
  }

  @Access('admin')
  @Post()
  async create(
    @Body() body: ProjectInput,
    @Headers('authorization') authorization?: string,
  ): Promise<Project> {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    const input = this.validateInput(body)
    return this.governance.govern(
      { identity, action: 'project.create', target: input.key, write: true },
      async () => {
        if (await this.repo.findByKey(input.key)) {
          throw new ConflictException(`Project key already exists: ${input.key}`)
        }
        return this.repo.create(input, identity.username)
      },
    )
  }

  // A copy of a project (addendum 2026-11-05, E7): a new project under a new key and name with the
  // source's repository set, intake and repo tickets off and the caller as its only member. One
  // audited write; the audit row names the source, the copy and the read repositories it took,
  // since the copy puts them into another project (§6.4). The key follows the rules of a created
  // one; a taken key is the
  // same 409, a source that does not exist or is archived a 404.
  @Access('admin')
  @Post(':id/copy')
  async copy(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: unknown,
    @Headers('authorization') authorization?: string,
  ): Promise<Project> {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    const named: Partial<ProjectCopyInput> = parseBody(CopyBody, body)
    const { key, name } = this.validateInput({ ...named, description: '' } as ProjectInput)
    const copy = await this.governance.govern(
      {
        identity,
        action: 'project.copy',
        target: `${id}:${key}`,
        write: true,
        okDetail: (made) => ({
          source: id,
          project: (made as ProjectCopy).project.id,
          readRepositories: (made as ProjectCopy).readRepositories,
        }),
      },
      async () => {
        const made = await this.repo.copy(id, { key, name }, identity)
        if (!made) throw new NotFoundException(`Project ${id} not found`)
        return made
      },
    )
    return copy.project
  }

  // The key is immutable (design record 2026-11-04, §4.1): tickets name a project by it. A body may
  // repeat the key it has (the page sends the whole form), but naming another one is refused rather
  // than silently ignored, so a client never believes it re-keyed a project.
  @Access('admin')
  @Put(':id')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: Partial<ProjectInput>,
    @Headers('authorization') authorization?: string,
  ): Promise<Project> {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    const input = this.validateUpdate(body)
    const key = stringField(body?.key, 'key').trim()
    return this.governance.govern(
      { identity, action: 'project.update', target: String(id), write: true },
      async () => {
        if (key) {
          const current = await this.repo.getById(id)
          if (current?.status !== 'active') throw new NotFoundException(`Project ${id} not found`)
          if (current.key !== key) {
            throw new BadRequestException(
              `the project key cannot be changed (it is ${current.key})`,
            )
          }
        }
        const updated = await this.repo.update(id, input)
        if (!updated) throw new NotFoundException(`Project ${id} not found`)
        return updated
      },
    )
  }

  // "Delete" is a soft-archive — destructive bounded writes are not permitted by governance.
  @Access('admin')
  @Delete(':id')
  @HttpCode(204)
  async archive(
    @Param('id', ParseIntPipe) id: number,
    @Headers('authorization') authorization?: string,
  ): Promise<void> {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    await this.governance.govern(
      { identity, action: 'project.archive', target: String(id), write: true },
      async () => {
        const ok = await this.repo.archive(id)
        if (!ok) throw new NotFoundException(`Project ${id} not found`)
      },
    )
  }

  // Members of a project — visible to Admin or any member of that project.
  @Get(':id/members')
  async members(
    @Param('id', ParseIntPipe) id: number,
    @Headers('authorization') authorization?: string,
  ): Promise<ProjectMember[]> {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    return this.governance.govern(
      { identity, action: 'project.members.list', target: String(id) },
      async () => {
        await this.assertMember(identity, id)
        return this.repo.listMembers(id)
      },
    )
  }

  @Access('admin')
  @Post(':id/members')
  async addMember(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { userId?: number },
    @Headers('authorization') authorization?: string,
  ): Promise<ProjectMember[]> {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    const userId = body?.userId
    if (typeof userId !== 'number' || !Number.isInteger(userId)) {
      throw new BadRequestException('userId (integer) is required')
    }
    return this.governance.govern(
      { identity, action: 'project.member.add', target: `${id}:${userId}`, write: true },
      async () => {
        const project = await this.repo.getById(id)
        if (project?.status !== 'active') {
          throw new NotFoundException(`Project ${id} not found`)
        }
        if (!(await this.repo.userExists(userId))) {
          throw new NotFoundException(`User ${userId} not found`)
        }
        // Idempotent: an existing member is a no-op (on conflict do nothing), and either way the
        // answer is the member list, so the repo's 'added' | 'exists' outcome is not needed here.
        await this.repo.addMember(id, userId, identity.username)
        return this.repo.listMembers(id)
      },
    )
  }

  @Access('admin')
  @Delete(':id/members/:userId')
  @HttpCode(204)
  async removeMember(
    @Param('id', ParseIntPipe) id: number,
    @Param('userId', ParseIntPipe) userId: number,
    @Headers('authorization') authorization?: string,
  ): Promise<void> {
    const identity = this.auth.authenticate(AuthService.bearer(authorization))
    await this.governance.govern(
      { identity, action: 'project.member.revoke', target: `${id}:${userId}`, write: true },
      async () => {
        const ok = await this.repo.removeMember(id, userId)
        if (!ok) throw new NotFoundException(`Member ${userId} not in project ${id}`)
      },
    )
  }

  // --- shared guards/validation (Task 3 reuses assertMember) ---
  private isAdmin(identity: Identity): boolean {
    return identity.role === ADMIN_ROLE
  }

  // Admin passes; otherwise the caller must be a member. Reused by phase-2 morning-report endpoints
  // via ProjectsRepo.isMember.
  protected async assertMember(identity: Identity, projectId: number): Promise<void> {
    if (this.isAdmin(identity)) return
    if (!(await this.repo.isMember(identity, projectId))) {
      throw new ForbiddenException('Not a member of this project')
    }
  }

  // The body is raw JSON behind a TS annotation, so `{"key": 123}` used to reach `.trim()` and
  // answer 500. A field of the wrong type is the caller's error, a 400.
  protected validateInput(body: ProjectInput): ProjectInput {
    const key = stringField(body?.key, 'key').trim()
    const name = stringField(body?.name, 'name').trim()
    if (!key) throw new BadRequestException('key is required')
    if (!name) throw new BadRequestException('name is required')
    return { key, name, description: stringField(body?.description, 'description').trim() }
  }

  protected validateUpdate(body: Partial<ProjectInput> | undefined): ProjectUpdate {
    const name = stringField(body?.name, 'name').trim()
    if (!name) throw new BadRequestException('name is required')
    return { name, description: stringField(body?.description, 'description').trim() }
  }
}

// An optional string field: absent reads as '', any other type is refused.
function stringField(value: unknown, field: string): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new BadRequestException(`${field} must be a string`)
  return value
}
