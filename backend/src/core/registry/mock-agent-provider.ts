import type { AgentDescriptor } from './descriptor'
import { filterGateway, walkToolset } from './spi'
import type { AgentProvider, CallContext, RunRequest, RunResult, ToolGateway } from './spi'

// `MockAgentProvider` (DESIGN-0014-D §The two SPIs) — the demo realisation of the agent axis behind
// the `mock|real` seam. It makes **no model call**: it deterministically "uses" each tool in its
// descriptor's `toolset` once, reaching every backend **only** through the ToolGateway it is handed —
// which `run()` first filters to that toolset, so the agent cannot touch a tool it was not bound to.
// A real `OpenAiCompatibleAgentProvider` swaps in a model loop behind this same `AgentProvider.run`
// contract; the governance envelope and attribution are unchanged because every call still goes
// through the gateway.
export class MockAgentProvider implements AgentProvider {
  constructor(private readonly desc: AgentDescriptor) {
    if (desc.executorProvider !== 'mock') {
      throw new Error(
        `MockAgentProvider requires executorProvider:mock — got ${desc.executorProvider}`,
      )
    }
  }

  descriptor(): AgentDescriptor {
    return this.desc
  }

  async run(req: RunRequest, gateway: ToolGateway, ctx: CallContext): Promise<RunResult> {
    // The agent only ever sees its filtered slice of the curated surface.
    const filtered = filterGateway(gateway, this.desc.toolset)
    const steps = await walkToolset(filtered, req, ctx)

    return {
      agent: this.desc.id,
      steps,
      output: {
        summary: `mock run of '${req.prompt}' over ${steps.length} tool(s)`,
        provider: this.desc.provider,
      },
    }
  }
}
