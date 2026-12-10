import { ServiceUnavailableException } from '@nestjs/common'

/**
 * An in-process agent that may not run. A ServiceUnavailableException on purpose: every in-process
 * call site already maps "no model available" (the same class) to its own outcome.
 */
export class AgentNotAdmittedError extends ServiceUnavailableException {
  constructor(
    readonly agent: string,
    reason: string,
  ) {
    super(reason)
    this.name = 'AgentNotAdmittedError'
  }
}
