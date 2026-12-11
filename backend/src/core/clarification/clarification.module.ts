import { Module } from '@nestjs/common'
import { IN_PROCESS_AGENTS } from '../../runtime/agt/in-process-agents'
import { InProcessAgentsService } from '../../runtime/agt/inprocess/in-process-agents.service'
import { ClarificationService } from './clarification.service'
import { CONFIRMING_JUDGE, DECIDING_JUDGE } from './clarification.tokens'
import { InProcessTextGenerator } from './in-process-text'
import { ProductOwnerAgent } from './product-owner.agent'
import { UI_DESIGN_RULES_TEXT } from './ui-rules.generated'
import { UiUxAgent } from './ui-ux.agent'

// Level 1 of the clarification ladder (K-200, VEX §9.11), restored under the new model: both judges are
// in-process Agents reached only through AGT's `InProcessAgents.run` (admission by registry row
// `agent:product-owner` / `agent:ui-ux`, default deny). A ruling that stands is recorded by the caller
// (VEX writes it as a Journal `decision` entry, G-05); the old `decision_record` table is retired.
// The escalation routing above level 1 (levels 2-4) is VEX's, not this library's.
@Module({
  providers: [
    ClarificationService,
    {
      provide: DECIDING_JUDGE,
      useFactory: (agents: InProcessAgentsService) =>
        new ProductOwnerAgent(new InProcessTextGenerator(agents, IN_PROCESS_AGENTS.productOwner)),
      inject: [InProcessAgentsService],
    },
    {
      provide: CONFIRMING_JUDGE,
      useFactory: (agents: InProcessAgentsService) =>
        new UiUxAgent(
          new InProcessTextGenerator(agents, IN_PROCESS_AGENTS.uiUx),
          UI_DESIGN_RULES_TEXT,
        ),
      inject: [InProcessAgentsService],
    },
  ],
  exports: [ClarificationService],
})
export class ClarificationModule {}
