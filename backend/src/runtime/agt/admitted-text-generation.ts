import type {
  TextCall,
  TextGenerationService,
  WorkspaceCall,
} from '../../core/textgen/textgen.service'
import { AgentNotAdmittedError } from './agent-not-admitted.error'
import type { AdmitResult, AgentRegistry } from './agt.types'
import type { InProcessAgent } from './in-process-agents'

/** What an in-process agent needs from text generation. */
export type TextGenerator = Pick<
  TextGenerationService,
  'generate' | 'generateInWorkspace' | 'available' | 'workspaceAvailable'
>

/** DI token for one agent's text generation: `@Inject(admittedTextGeneration(IN_PROCESS_AGENTS.x))`. */
export function admittedTextGeneration(agent: InProcessAgent): string {
  return `AdmittedTextGeneration:${agent}`
}

type Admission = Pick<AgentRegistry, 'admit'> & {
  agentRef?(agentId: string): { id: string; version: string } | undefined
}

/**
 * Text generation for ONE in-process agent, admitted against the registry before it reaches a model
 * (default deny, K-107/K-115).
 *
 * Unbound, each `generate` / `generateInWorkspace` counts as one run and asks the registry first. A
 * site that knows the run it serves binds the facade to it (`boundToRun`): the run is admitted once, on
 * its first model call, and later calls reuse the verdict, so a run of many calls leaves one
 * `admission_audit` row. A refusal throws `AgentNotAdmittedError` (a 503 every caller already answers as
 * "no model") and the model is never called. Asking whether a model is bound starts nothing, so
 * `available` / `workspaceAvailable` pass straight through.
 */
export class AdmittedTextGeneration implements TextGenerator {
  private decided?: Promise<AdmitResult>

  constructor(
    private readonly textgen: TextGenerator,
    private readonly registry: Admission,
    readonly agent: InProcessAgent,
    private readonly runId?: string,
  ) {}

  forRun(runId: string): AdmittedTextGeneration {
    return new AdmittedTextGeneration(this.textgen, this.registry, this.agent, runId)
  }

  available(purpose: string): boolean {
    return this.textgen.available(purpose)
  }

  workspaceAvailable(purpose: string): boolean {
    return this.textgen.workspaceAvailable(purpose)
  }

  async generate(system: string, userText: string, call: TextCall): Promise<string> {
    await this.admit()
    return this.textgen.generate(system, userText, {
      ...call,
      agent: this.agent,
      ...this.agentRef(),
    })
  }

  async generateInWorkspace(
    system: string,
    userText: string,
    dir: string,
    call: WorkspaceCall,
  ): Promise<string> {
    await this.admit()
    return this.textgen.generateInWorkspace(system, userText, dir, { ...call, ...this.agentRef() })
  }

  // The agent's id and content version for the ledger row; recorded, never checked.
  private agentRef(): Pick<TextCall, 'agentRef'> {
    const ref = this.registry.agentRef?.(this.agent)
    return ref === undefined ? {} : { agentRef: ref }
  }

  private async admit(): Promise<void> {
    const pending =
      this.decided ??
      this.registry.admit({
        agentId: this.agent,
        usage: 'textgen',
        correlation: { runId: this.runId },
      })
    if (this.runId !== undefined) this.decided = pending
    const r = await pending
    if (r.status === 'refused')
      throw new AgentNotAdmittedError(this.agent, `${r.reason}: ${r.detail}`)
  }
}

export function boundToRun(textgen: TextGenerator, runId: string): TextGenerator {
  return textgen instanceof AdmittedTextGeneration ? textgen.forRun(runId) : textgen
}
