import type { AgentDescriptor } from '../core/registry/descriptor'
import { filterGateway, walkToolset } from '../core/registry/spi'
import type {
  AgentProvider,
  CallContext,
  RunRequest,
  RunResult,
  ToolGateway,
} from '../core/registry/spi'

export type GenerateFn = (system: string, userText: string) => Promise<string>

// The `real` half of the executor's `mock|real` agent seam (DESIGN-0015 §Executor) — a model-backed
// `AgentProvider`. It reaches backends ONLY through the governed, toolset-filtered gateway (so the
// governance envelope, attribution and audit trace are identical to the mock provider), then calls the
// shared `TextGenerationService` to produce the run's REAL output: the capability's resolved prompt is
// the system message, the caller's input text is the user message. Only `{system, userText}` reaches
// the model — no caller identity (TextGenerationService §6).
export class TextGenAgentProvider implements AgentProvider {
  constructor(
    private readonly desc: AgentDescriptor,
    private readonly generate: GenerateFn,
  ) {}

  descriptor(): AgentDescriptor {
    return this.desc
  }

  async run(req: RunRequest, gateway: ToolGateway, ctx: CallContext): Promise<RunResult> {
    // Same governed surface as the mock: walk the agent's filtered toolset so every tool use stays
    // bound to the run's identity + correlationId + attribution.
    const filtered = filterGateway(gateway, this.desc.toolset)
    const steps = await walkToolset(filtered, req, ctx)

    const userText =
      typeof req.input?.text === 'string' && req.input.text.trim()
        ? req.input.text
        : JSON.stringify(req.input ?? {})
    const text = await this.generate(req.prompt, userText)

    return { agent: this.desc.id, steps, output: { text } }
  }
}
