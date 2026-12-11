import type { TextGenerator } from '../../runtime/agt/admitted-text-generation'
import type { InProcessAgentsService } from '../../runtime/agt/inprocess/in-process-agents.service'
import type { TextCall } from '../textgen/textgen.service'

/** A judge's model access refused or failed: the clarification service turns any throw into `judge-unavailable`. */
export class JudgeCallFailed extends Error {}

/**
 * Text generation for one level 1 judge, over AGT's `InProcessAgents.run` (VEX §9.11, K-200): the run is
 * admitted against the registry row, queued, frozen and recorded in `inprocess_run` like every other
 * in-process Agent call; AGT's transportRetry applies. The judges call `generate` only.
 */
export class InProcessTextGenerator implements TextGenerator {
  constructor(
    private readonly agents: Pick<InProcessAgentsService, 'run'>,
    private readonly agentId: string,
  ) {}

  available(): boolean {
    return true
  }

  workspaceAvailable(): boolean {
    return false
  }

  async generate(system: string, user: string, call: TextCall): Promise<string> {
    const r = await this.agents.run({
      agentId: this.agentId,
      usage: 'judge',
      input: { system, user },
      attribution: { ticketId: call.ticketId ?? undefined },
    })
    if (r.status === 'ok' && typeof r.output === 'string') return r.output
    throw new JudgeCallFailed(
      r.status === 'ok'
        ? 'judge output is not text'
        : r.status === 'busy'
          ? 'in-process queue busy'
          : `${r.status}: ${'reason' in r ? r.reason : r.reasons.join(', ')}`,
    )
  }

  generateInWorkspace(): Promise<string> {
    return Promise.reject(new JudgeCallFailed('level 1 judges run without a workspace'))
  }
}
