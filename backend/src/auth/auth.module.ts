import { Module } from '@nestjs/common'
import { UsersModule } from '../users/users.module'
import { AccountAdminController } from './account-admin.controller'
import { AuthController } from './auth.controller'
import { GroupRoleStore } from './group-role.store'
import { MemberProvisioning } from './member-provisioning'
import { OidcController } from './oidc/oidc.controller'
import { OidcService } from './oidc/oidc.service'

// The login app faces (DESIGN-0027): local username/password (AuthController), Keycloak-brokered SSO
// (OidcController) and the Admin-only account/mapping face (AccountAdminController).
// AuthAccountStore / AuthService / GovernanceService come from the global CoreModule. UsersModule is
// imported so OidcController can add a first-time SSO sign-in to the member directory (users table),
// and so MemberProvisioning can give every local login account its member row at boot.
//
// GroupRoleStore is exported for a module that can import AuthModule. Today none does: ApprovalModule
// and NotificationModule each build their own instance off PG_POOL instead, because importing
// AuthModule pulls in OidcService, whose ESM-only `openid-client` jest cannot load. Those extra
// instances are safe: the store keeps no in-memory state, only SQL, and its DDL is
// `create table if not exists`.
@Module({
  imports: [UsersModule],
  controllers: [AuthController, OidcController, AccountAdminController],
  providers: [OidcService, GroupRoleStore, MemberProvisioning],
  exports: [GroupRoleStore],
})
export class AuthModule {}
