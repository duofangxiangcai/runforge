import { Module } from '@nestjs/common'
import { PostgresPromptRepository } from './postgres-prompt-repository'
import type { PromptRepository } from './prompt-repository'
import { PromptService } from './prompt.service'

// Injection token for the persistence seam (DESIGN-0023 §Faces). Bound to the pooled-Postgres
// repository (the `prompt` table on `core/db`); `InMemoryPromptRepository` remains the unit-test /
// offline stand-in behind the same `PromptRepository` port — the service above never changes.
export const PROMPT_REPOSITORY = Symbol('PROMPT_REPOSITORY')

// `core/prompts` (REQ-0029 kernel): the one prompt-lookup implementation, exported as a library so
// in-stack callers (executor / agent-binding / ticket-assist) and the thin faces (REST controller,
// gateway `prompt.read` resource) all share it. No controller here — this is the library; the REST
// face lives in its own `prompt-api/` app module.
//
// `PostgresPromptRepository` is registered as a class so Nest owns its lifecycle (its
// `onApplicationBootstrap` creates + seeds the `prompt` table and loads the snapshot); the
// `PROMPT_REPOSITORY` port aliases it via `useExisting`.
@Module({
  providers: [
    PostgresPromptRepository,
    { provide: PROMPT_REPOSITORY, useExisting: PostgresPromptRepository },
    {
      provide: PromptService,
      useFactory: (repository: PromptRepository) => new PromptService(repository),
      inject: [PROMPT_REPOSITORY],
    },
  ],
  exports: [PromptService],
})
export class PromptModule {}
