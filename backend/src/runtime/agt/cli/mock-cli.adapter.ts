import type { AgentCliPort, AttemptContext, LaunchSpec, UnifiedEvent } from '../agt.types'
import { PROMPT_FILE, STOP_SEQUENCE } from './launch-refs'

/**
 * The offline CLI: what it "runs" is `true`, no model call happens, so it declares no credential
 * variable (an empty list is an answer, not an omission). Bound to tests and the toy flow; admitted
 * only under the `mock-cli` exemption.
 */
export class MockCliAdapter implements AgentCliPort {
  readonly cliFamily = 'mock-cli'
  readonly credentialEnv = [] as const

  buildLaunch(ctx: AttemptContext): LaunchSpec {
    return {
      argv: ['true'],
      env: {},
      files: [{ path: PROMPT_FILE, content: ctx.prompt }],
      sessionIdShape: '^mock-.+$',
      modelAlias: ctx.modelAlias,
    }
  }

  resumeSpec(sessionId: string, ctx: AttemptContext): LaunchSpec {
    if (!sessionId.startsWith('mock-'))
      throw new Error(`session id "${sessionId}" does not match ^mock-.+$`)
    return this.buildLaunch(ctx)
  }

  stopInnerLoop(): { signal: 'SIGINT' | 'stdin'; payload?: string } {
    return { signal: 'SIGINT' }
  }

  stopSequence(): { signal: string; afterMs: number }[] {
    return STOP_SEQUENCE
  }

  parseEvent(line: string): UnifiedEvent[] {
    return line.trim() === '' ? [] : [{ type: 'cli-event', name: 'line', data: line }]
  }
}
