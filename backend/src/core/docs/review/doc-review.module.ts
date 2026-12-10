import { Module } from '@nestjs/common'
import { TextGenModule } from '../../textgen/textgen.module'
import { AgentRegisterModule } from '../../../runtime/agt/agent-register.module'
import { DocReviewAgent } from './doc-review.agent'

// A module of its own rather than a provider on `DocsModule`. `DocsModule` is the reading surface,
// and its own factory comments record why a provider added there is expensive to get wrong: its
// factories run before `onModuleInit` provisions credentials, and a factory that throws aborts the
// whole application bootstrap rather than this one feature. Nothing about the reviewer needs to be
// inside it — it shares no state with the doc sources and reads none of their working copies.
//
// The agent's model calls are admitted against the agent register (UC-OPS-11) through the admitted
// text generation `AgentRegisterModule` provides. That module is `@Global`; it is imported here as
// well so a spec that compiles this module alone still resolves it.
@Module({
  imports: [TextGenModule, AgentRegisterModule],
  providers: [DocReviewAgent],
  exports: [DocReviewAgent],
})
export class DocReviewModule {}
