import { Module } from '@nestjs/common'
import type { Pool } from 'pg'
import { PG_POOL } from '../core/db/database.module'
import { AiProviderModule } from '../core/ai-provider'
import { PromptModule } from '../core/prompts/prompt.module'
import { GatewayModule } from '../gateway/gateway.module'
import { AgentCatalog } from './agent-catalog'
import { AgentController } from './agent.controller'
import { AgentExecutor } from './agent-executor.service'
import { AGENT_STATE, InMemoryAgentState, PgAgentState } from './agent-state.port'
import { BindingStore } from './binding.store'
import { RunStore } from './run.store'

// DESIGN-0015 — the agent binding + execution feature, riding on the REQ-0020 abstraction. It imports
// `GatewayModule` for the governed `ToolGatewayService` (the agent's tool surface + the write-back
// path) and reaches the registry/auth/prompts via the global `CoreModule`/`PromptModule`. No new
// abstraction — only the feature: bindings, the executor (queue + worker pool, mock provider seam),
// the runs store, and the catalog projected from the registry.
@Module({
  imports: [GatewayModule, PromptModule, AiProviderModule],
  controllers: [AgentController],
  providers: [
    {
      // Durable where there is a database, in memory where there is none (composed specs).
      provide: AGENT_STATE,
      inject: [{ token: PG_POOL, optional: true }],
      useFactory: (pool?: Pool) => (pool ? new PgAgentState(pool) : new InMemoryAgentState()),
    },
    BindingStore,
    RunStore,
    AgentCatalog,
    AgentExecutor,
  ],
  exports: [AgentExecutor, RunStore],
})
export class AgentModule {}
