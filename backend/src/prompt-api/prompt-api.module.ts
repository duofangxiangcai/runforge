import { Module } from '@nestjs/common'
import { PromptModule as CorePromptModule } from '../core/prompts/prompt.module'
import { PromptController } from './prompt.controller'

// The thin REST app (`apps/prompt`, DESIGN-0023 §Faces) over the shared `core/prompts` library. It
// only adds the HTTP surface — auth + query parsing + 404 mapping — and delegates every lookup to the
// exported `PromptService`. The `AuthService` it uses comes from the global CoreModule.
@Module({
  imports: [CorePromptModule],
  controllers: [PromptController],
})
export class PromptApiModule {}
