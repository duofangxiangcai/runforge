import { Global, Module } from '@nestjs/common'
import { TextGenModule } from '../../core/textgen/textgen.module'
import { TextGenerationService } from '../../core/textgen/textgen.service'
import { AdmittedTextGeneration, admittedTextGeneration } from './admitted-text-generation'
import { AgtModule } from './agt.module'
import { TEXT_GENERATION_AGENTS } from './in-process-agents'
import { AgentRegistryService } from './registry/agent-registry.service'

/** One admitted text generation provider per in-process agent, admitted by the AGT registry. */
@Global()
@Module({
  imports: [TextGenModule, AgtModule],
  providers: TEXT_GENERATION_AGENTS.map((agent) => ({
    provide: admittedTextGeneration(agent),
    inject: [TextGenerationService, AgentRegistryService],
    useFactory: (textgen: TextGenerationService, registry: AgentRegistryService) =>
      new AdmittedTextGeneration(textgen, registry, agent),
  })),
  exports: TEXT_GENERATION_AGENTS.map((agent) => admittedTextGeneration(agent)),
})
export class AgentRegisterModule {}
