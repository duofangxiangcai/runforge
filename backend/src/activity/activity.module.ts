import { Module } from '@nestjs/common'
import { ActivityController } from './activity.controller'

// The Activity / Audit app (DESIGN-0021): the read-only BFF over the governance-emitted audit log. No
// new store and no providers of its own — `AuthService` + `GovernanceService` + `AuditStore` come from
// the global CoreModule; the controller only reads + governs.
@Module({
  controllers: [ActivityController],
})
export class ActivityModule {}
