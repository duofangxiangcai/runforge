import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common'
import { AuditStore } from '../core/audit/audit.store'
import { GovernanceService } from '../core/governance/governance.service'
import { SecretStore } from '../core/secrets/secret-store'
import { GATEWAY_TOOLSET } from './gateway.tokens'
import { kbSearchAuditDetail } from './kb-search-audit'
import { validateToolInput } from './mcp/mcp-arg-validation'
import { toDescriptor } from './tool'
import type { CallContext, GatewayTool, ToolDescriptor, ToolResult } from './tool'

// The gateway spine (DESIGN-0014 overview): one governed front door. Holds the curated tool
// registry and runs every call through the request lifecycle — resolve descriptor → check
// listed/enabled (white-list) → bounded-write guard (writes) → invoke → audit. The deep registry /
// descriptor / SPI model is DESIGN-0014-D; this is the minimal router those plug into.
@Injectable()
export class ToolGatewayService implements OnModuleInit {
  private readonly tools = new Map<string, GatewayTool>()

  constructor(
    private readonly gov: GovernanceService,
    private readonly audit: AuditStore,
    private readonly secrets: SecretStore,
    @Inject(GATEWAY_TOOLSET) private readonly toolset: GatewayTool[],
  ) {}

  onModuleInit(): void {
    for (const tool of this.toolset) {
      this.register(tool)
    }
  }

  // Add a tool to the curated surface. Writes are pushed onto the governance bounded-write
  // allow-list (which itself refuses destructive actions), so a write tool can only ever be a
  // non-destructive relay-write.
  register(tool: GatewayTool): void {
    if (this.tools.has(tool.name)) {
      throw new Error(`Tool already registered: ${tool.name}`)
    }
    if (tool.kind === 'write') {
      this.gov.registerWrite(tool.action)
    }
    this.tools.set(tool.name, tool)
  }

  // The white-list a client sees — enabled tools only, contract only (no handler/credentials).
  list(): ToolDescriptor[] {
    return [...this.tools.values()].filter((t) => t.enabled !== false).map(toDescriptor)
  }

  // Run one call through the envelope. Unknown/disabled tools get a clean error, audited as
  // denied, with no internals leaked. Allowed calls execute inside governance.govern() so the
  // bounded-write guard and the audit emit are the same single path every other module uses.
  async invoke(ctx: CallContext): Promise<ToolResult> {
    // The one audit line for a denial at the door. It used to be a literal spelled out on the spot,
    // missing `axis` and `attribution` — so once an agent-driven call was denied, that record could
    // not be attributed to the run that started it (REQ-0021's traceability broke at the denial
    // step, of all steps the one that most needs to be traceable). It is written as a function
    // because there are two denials below, and "the fix lands on only one side of the seam you cut
    // yourself" is a defect that keeps recurring on this branch.
    const denied = (action: string) =>
      this.audit.append({
        actor: ctx.identity.username,
        action,
        target: ctx.tool,
        outcome: 'denied',
        runId: ctx.runId,
        axis: 'connector',
        attribution: ctx.attribution,
      })

    const tool = this.tools.get(ctx.tool)
    if (!tool || tool.enabled === false) {
      // The tool is unknown, so there is no action of its own to write down — all that can be
      // recorded is this door itself.
      denied('gateway.invoke')
      throw new NotFoundException(`Tool not available: ${ctx.tool}`)
    }

    // Input validation belongs to **this door**, not to any one transport. It used to hang off the
    // MCP transport alone (`mcp-server.factory.ts`), so `POST /api/gateway/invoke` and the agent's
    // SPI both went around it — and what went around it was precisely kb.search / kb.read /
    // prompt.read: an empty `q` gets turned into an empty query by the `str()` inside the tool, and
    // back comes `{hits: []}` with **no** `degraded`, that is, "the caller got it wrong" wearing the
    // clothes of "the knowledge base does not have it" (design 2026-08-04 §6.1, the most severe
    // failure mode, produced by our own front door).
    //
    // What is validated is the very schema `tools/list` sends to the client (the same function, the
    // same object), so the advertised contract and the enforced contract cannot drift; a tool with
    // no schema in the directory returns `[]`, and its behaviour does not change by one word.
    // The call on the MCP side stays: it has to turn the problems into an `isError` content block at
    // the protocol level, and it happens before the governance envelope.
    const problems = validateToolInput(ctx.tool, ctx.input ?? {})
    if (problems.length > 0) {
      // Same class as "unknown tool": a denial has to leave a trace, and as `denied` — this door
      // blocked it, the tool never ran at all (`error` means it ran and failed). Recording it as ok
      // would show anyone going through the audit later "it was queried, it succeeded"; recording
      // nothing at all makes repeated knocking at the door with bad arguments invisible.
      // Use the tool's own `action` (not the `gateway.invoke` of the unknown-tool line): here the
      // tool is known, and only by writing it down can this line be found under the same action as
      // the lines where it succeeded.
      denied(tool.action)
      throw new BadRequestException(problems.join('; '))
    }

    const data = await this.gov.govern(
      {
        identity: ctx.identity,
        action: tool.action,
        target: ctx.tool,
        write: tool.kind === 'write',
        runId: ctx.runId,
        axis: 'connector', // a relay-write/read over a backend connector
        attribution: ctx.attribution, // present when an agent run drives the call (REQ-0015)
        // UC-HARN-12: an agent's search keeps its query and hit citations on the ok row, so whether
        // the answer reached the attempt's artifacts can be judged afterwards. Agent front end only:
        // an editor session's searches are recorded as calls and nothing more.
        okDetail:
          ctx.callerKind === 'agent' && tool.action === 'kb.search'
            ? (result) => kbSearchAuditDetail(ctx.input, result)
            : undefined,
      },
      () => {
        // Fail closed on a missing credential reference: a tool that declares an `authRef` with no
        // secret provisioned behind it never runs. The resolved value is NOT handed to the handler,
        // and that is the contract rather than a gap: credential injection is the connector's own
        // responsibility. No production tool declares an `authRef` — the erpnext and gitlab axes run
        // as the caller, with the per-user credential their services hold (RelayService,
        // MrBffService) — so the only tools that carry one are the test fixture's (mock-toolset.ts).
        // A connector that needs a service credential resolves it inside its adapter, by the same
        // reference, rather than receiving it through `ctx`.
        const credential = tool.authRef ? this.secrets.resolve(tool.authRef) : undefined
        void credential // resolved to fail closed only; see above for why it is not passed on
        return tool.handler(ctx)
      },
    )

    return { tool: ctx.tool, outcome: 'ok', data }
  }
}
