import { ConfigModule } from '@nestjs/config'
import { Test } from '@nestjs/testing'
import { CoreModule } from '../core/core.module'
import { DatabaseModule } from '../core/db/database.module'
import { IntegrationSettingsModule } from '../core/settings/integration-settings.module'
import { AgentModule } from './agent.module'
import { AgentExecutor } from './agent-executor.service'
import { RunStore } from './run.store'

describe('AgentModule', () => {
  it('exports AgentExecutor and RunStore for other modules to inject', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true }),
        DatabaseModule,
        CoreModule,
        IntegrationSettingsModule,
        AgentModule,
      ],
    }).compile()
    expect(moduleRef.get(AgentExecutor)).toBeInstanceOf(AgentExecutor)
    expect(moduleRef.get(RunStore)).toBeInstanceOf(RunStore)
  })
})
