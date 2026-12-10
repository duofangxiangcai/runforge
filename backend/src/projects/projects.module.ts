import { Module } from '@nestjs/common'
import { ProjectsController } from './projects.controller'
import { ProjectsRepo } from './projects.repo'
import { ProjectRepositorySetStore } from './project-repository-set.store'
import { UsersModule } from '../users/users.module'

// The project tenant layer. AuthService + GovernanceService + AuditStore come from the global
// CoreModule; PG_POOL from the global DatabaseModule.
//
// ProjectsRepo is exported because HandoffEntryController injects it. The repo performs no
// authorization (admin-only writes and the membership check live in ProjectsController), so a
// consumer must do its own check before it reads or writes a project.
@Module({
  // UsersModule provides UsersService, which ProjectsController injects; without the import Nest
  // fails at DI resolution. The table ORDER it secures is explicit in the controller:
  // `onApplicationBootstrap` runs UsersService.ensureTables() (which creates `users`) before this
  // module's own DDL, because `project_member` FK-references `users`.
  imports: [UsersModule],
  controllers: [ProjectsController],
  // ProjectRepositorySetStore is exported for the workflow module, which governs the set's edits
  // (it holds the bindings and the runs the rules read) and reads the set for the multi-repo path.
  providers: [ProjectsRepo, ProjectRepositorySetStore],
  exports: [ProjectsRepo, ProjectRepositorySetStore],
})
export class ProjectsModule {}
