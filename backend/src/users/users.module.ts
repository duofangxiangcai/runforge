import { Module } from '@nestjs/common'
import { UsersController } from './users.controller'
import { UsersService } from './users.service'

@Module({
  controllers: [UsersController],
  providers: [UsersService],
  // Exported so importing modules can inject it (projects, auth, notification). The bootstrap DDL
  // order (`project_member` FK-references `users`) comes from ProjectsModule listing UsersModule in
  // its `imports`, which instantiates UsersService first; the export does not order anything.
  exports: [UsersService],
})
export class UsersModule {}
