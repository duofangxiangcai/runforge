import { Global, Module } from '@nestjs/common'
import { ConfigModule } from '@nestjs/config'
import { Test } from '@nestjs/testing'
import { CoreModule } from '../core/core.module'
import { DatabaseModule } from '../core/db/database.module'
import { IntegrationSettingsModule } from '../core/settings/integration-settings.module'
import { MODEL_ROUTE_PORT, type ModelRoutePort } from '../runtime/agt/model-route.port'
import { AgentModule } from './agent.module'
import { AgentExecutor } from './agent-executor.service'
import { RunStore } from './run.store'

// Composed module tests do not import the real (global) MgwModule, but AGT's registry requires its
// route port at construction time. A global stub keeps this spec about AgentModule's exports.
@Global()
@Module({
  providers: [
    {
      provide: MODEL_ROUTE_PORT,
      useValue: {
        listPurposes: async () => [],
        routeIndependent: async () => false,
        call: async () => ({ text: '' }),
      } satisfies ModelRoutePort,
    },
  ],
  exports: [MODEL_ROUTE_PORT],
})
class RouteStubModule {}

describe('AgentModule', () => {
  it('exports AgentExecutor and RunStore for other modules to inject', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true }),
        DatabaseModule,
        CoreModule,
        IntegrationSettingsModule,
        RouteStubModule,
        AgentModule,
      ],
    }).compile()
    expect(moduleRef.get(AgentExecutor)).toBeInstanceOf(AgentExecutor)
    expect(moduleRef.get(RunStore)).toBeInstanceOf(RunStore)
  })
})
