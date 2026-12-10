import { Module } from '@nestjs/common'
import { AiProviderModule } from '../ai-provider.module'
import { AiProviderController } from './ai-provider.controller'
import { GatewayAdminController } from './gateway-admin.controller'
import { ModelGatewayController } from './model-gateway.controller'

// The thin REST app over the shared `core/ai-provider` library (REQ-0030). It adds only the HTTP
// surface — auth + the CRUD / credential / disable / delete / test endpoints — and delegates every
// operation to the exported `AiProviderService` / `AiProviderTester`. `AuthService` comes from the
// global CoreModule. The gateway page routes (`GatewayAdminController`) share the `/ai-providers`
// prefix and are registered FIRST: Express matches in registration order, and `GET /routes`,
// `GET /state` or `PUT /settings` must not be taken for `GET /:id` / `PUT /:id`. The model routes
// (`ModelGatewayController`, `/ai/v1/*`) take a gateway token, not a session.
@Module({
  imports: [AiProviderModule],
  controllers: [GatewayAdminController, AiProviderController, ModelGatewayController],
})
export class AiProviderApiModule {}
