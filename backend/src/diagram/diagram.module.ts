import { Module } from '@nestjs/common'
import { KbModule } from '../core/kb/kb.module'
import { AiProviderModule, MODEL_GATEWAY, type ModelGateway } from '../core/ai-provider'
import { selectStreamer } from '../core/kb/answer/provider-selection'
import { DiagramAssistController } from './diagram-assist.controller'
import {
  DiagramAssistService,
  DIAGRAM_TEXT_STREAMER,
  type DiagramStreamerSource,
} from './diagram-assist.service'

// The diagram-assist BFF module (spec 2026-06-17). Mirrors KbApiModule's wiring: imports KbModule
// (KbReadService) and binds the text streamer to the `diagram` purpose of the gateway: the route
// behind it is read at every call, and a purpose without one is a typed refusal. AuthService and
// GovernanceService come from the global CoreModule.
@Module({
  imports: [KbModule, AiProviderModule],
  controllers: [DiagramAssistController],
  providers: [
    {
      provide: DIAGRAM_TEXT_STREAMER,
      inject: [MODEL_GATEWAY],
      useFactory: (gateway: ModelGateway): DiagramStreamerSource => {
        const streamer = selectStreamer(gateway, 'diagram')
        return () => streamer
      },
    },
    DiagramAssistService,
  ],
})
export class DiagramModule {}
