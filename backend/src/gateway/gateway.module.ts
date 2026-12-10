import { Module } from '@nestjs/common'
import { ConnectorRuntime } from '../core/connectors/connector-runtime'
import { connectorToolset } from '../core/connectors/connector-toolset'
import {
  ERPNEXT_RELAY_DESCRIPTOR,
  ErpNextRelayConnector,
} from '../core/connectors/erpnext-relay-connector'
import { DocAgentService } from '../core/docs/agent/doc-agent.service'
import { docsAgentToolset } from '../core/docs/agent/docs-agent-toolset'
import { DocsModule } from '../core/docs/docs.module'
import { DocsService } from '../core/docs/docs.service'
import { docsToolset } from '../core/docs/docs-toolset'
import { KbModule } from '../core/kb/kb.module'
import { KbReadService } from '../core/kb/kb-read.service'
import { KbSearchService } from '../core/kb/kb-search.service'
import { kbToolset } from '../core/kb/kb-toolset'
import { IntentService } from '../session/intent.service'
import { SessionTelemetry } from '../session/session-telemetry'
import { sessionToolset } from '../session/session-toolset'
import { SessionModule } from '../session/session.module'
import { PromptModule } from '../core/prompts/prompt.module'
import { promptResource } from '../core/prompts/prompt-resource'
import { PromptService } from '../core/prompts/prompt.service'
import { DocAgentApiModule } from '../doc-agent-api/doc-agent-api.module'
import { MrBffModule } from '../mr-bff/mr-bff.module'
import { MrBffService } from '../mr-bff/mr-bff.service'
import { RelayModule } from '../relay/relay.module'
import { RelayService } from '../relay/relay.service'
import { GatewayController } from './gateway.controller'
import { GATEWAY_TOOLSET } from './gateway.tokens'
import { gitlabMrToolset } from './gitlab-mr-toolset'
import { McpBearerVerifier } from './mcp/mcp-bearer'
import { McpController } from './mcp/mcp.controller'
import { McpSessionRegistry } from './mcp/mcp-session.registry'
import { ToolGatewayService } from './tool-gateway.service'

// The MCP Backend Gateway, built on the CoreModule kernel (GovernanceService + AuditStore, global).
// The `GATEWAY_TOOLSET` binding is the `mock|real` seam: the erpnext axis is the real HD Ticket
// connector and the gitlab axis is the per-user MR service (WP-41.27), and the KB axis is now the
// **real** ingested-index search + read (DESIGN-0014-C) — the mock `kb.search` is dropped in favour
// of `kbToolset(KbSearchService, KbReadService)`, which also registers `kb.read` so a client can
// expand what `kb.search` located (search + fetch is a hard pairing at the gateway boundary).
// Swapping any axis from mock→real never touches the gateway router. The `prompt.read` resource
// (DESIGN-0023) is added the same way — a local read backed by `core/prompts`, governed + audited
// like every other call.
//
// The `docs` axis joins on the same terms (design §4.1 option A): `docs.sources` / `docs.route` /
// `docs.read` are index routing over server-side clones of the engineering standards and
// paradise-knowledge — deliberately NOT merged into `kb.*`, because index routing produces no
// rankings that could fuse with RRF scores and the two degrade differently (a TEI outage is not a
// repository that would not clone). Merged, a harness could no longer tell "the standard does not
// cover this" from "the source could not be read" — design §6.1's worst failure mode.
//
// `McpController` + `McpSessionRegistry` are the Streamable HTTP transport (Q4 ruling) onto exactly
// this `ToolGatewayService` — a second transport, never a second door: every `tools/call` it serves
// runs through `invoke`, so the governance envelope and the audit trail are shared with the REST
// face. What the MCP surface exposes is narrower than what this module registers: `buildMcpServer`
// filters to the knowledge axes (`MCP_TOOL_AXES` — kb, docs, prompt), so the bounded-write
// `erpnext`/`gitlab` tools below are not reachable there.
//
// **Narrower is not read-only, and this sentence used to read as though it were.** The filter is by
// AXIS, not by `kind`, so a `write` tool on an exposed axis travels straight through it:
// `kb.document` is on `kb` and IS reachable over MCP — see the comment on the documentation agent
// lane below, which says so in the same words. What the filter keeps out is the erpnext and gitlab
// tools by name, because they sit on `erpnext`/`gitlab`; it keeps out nothing on the strength of being a
// write. Read the other way round, this paragraph is a plausible reason for a write tool to sit
// unnoticed on a permission default, which is what happened to `kb.document` in
// `harness/cli/opencode-permission.ts`.
@Module({
  imports: [
    DocAgentApiModule,
    DocsModule,
    KbModule,
    MrBffModule,
    PromptModule,
    RelayModule,
    SessionModule,
  ],
  controllers: [GatewayController, McpController],
  providers: [
    ToolGatewayService,
    McpSessionRegistry,
    McpBearerVerifier,
    {
      provide: GATEWAY_TOOLSET,
      useFactory: (
        kb: KbSearchService,
        kbRead: KbReadService,
        prompts: PromptService,
        docs: DocsService,
        agent: DocAgentService,
        intents: IntentService,
        sessionTelemetry: SessionTelemetry,
        relay: RelayService,
        mr: MrBffService,
      ) => [
        // The erpnext axis is the real HD Ticket relay (DESIGN-0014-B), run as the caller; the gitlab
        // axis is the per-user MR service. No demo mock is left in the production toolset.
        ...connectorToolset(
          new ConnectorRuntime(new ErpNextRelayConnector(ERPNEXT_RELAY_DESCRIPTOR, relay), {
            ttlMs: 15_000,
            resilience: {
              timeoutMs: 20_000,
              maxRetries: 1,
              baseDelayMs: 200,
              failureThreshold: 5,
              resetMs: 30_000,
            },
          }),
          'erpnext',
        ),
        ...gitlabMrToolset(mr),
        ...kbToolset(kb, kbRead),
        // `WP-40.5`: the session lane of `UC-DOCAG-1`. It is the first `write` tool reachable over
        // MCP, and it is reachable because the axis filter is by axis and this one is `kb`. What it
        // can do there is bounded by what it IS: a draft, authorized by a person elsewhere.
        ...docsAgentToolset(agent),
        ...promptResource(prompts),
        ...docsToolset(docs),
        // WP-39.7: the intent call is a TOOL because its caller is the agent, not a hook.
        ...sessionToolset(intents, sessionTelemetry),
      ],
      // The order is the factory's parameter order, and the two lanes that were merged here keep
      // it: the documentation agent sits where it sat, and the session pair follows it.
      inject: [
        KbSearchService,
        KbReadService,
        PromptService,
        DocsService,
        DocAgentService,
        IntentService,
        SessionTelemetry,
        RelayService,
        MrBffService,
      ],
    },
  ],
  exports: [ToolGatewayService], // DESIGN-0015: the agent feature runs + writes back through it
})
export class GatewayModule {}
