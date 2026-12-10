import { Module, type OnModuleInit } from '@nestjs/common'
import { AiProviderModule } from '../ai-provider'
import { openCodeTextModel } from '../kb/answer/env-selection'
import { warmOpenCodeText } from './opencode-text'
import { TextGenerationService } from './textgen.service'

// Provides the generic TextGenerationService over the model gateway (AiProviderModule).
@Module({
  imports: [AiProviderModule],
  providers: [TextGenerationService],
  exports: [TextGenerationService],
})
export class TextGenModule implements OnModuleInit {
  // Null unless KB_ANSWER_PROVIDER=opencode with a model and key, so nothing warms otherwise.
  onModuleInit(): void {
    warmOpenCodeText(openCodeTextModel())
  }
}
