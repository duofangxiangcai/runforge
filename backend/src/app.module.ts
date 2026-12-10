import { Module } from '@nestjs/common'
import { ConfigModule } from '@nestjs/config'
import { APP_GUARD } from '@nestjs/core'
import { AccessGuard } from './core/governance/access.guard'
import { AuthGuard } from './core/governance/auth.guard'
import { ActivityModule } from './activity/activity.module'
import { AgentModule } from './agent/agent.module'
import { AgentRegisterModule } from './runtime/agt/agent-register.module'
import { AgtModule } from './runtime/agt/agt.module'
import { AiProviderApiModule } from './core/ai-provider/api/ai-provider-api.module'
import { IntegrationSettingsApiModule } from './integration-settings-api/integration-settings-api.module'
import { AuthModule } from './auth/auth.module'
import { ConnectorCredentialsModule } from './connector-credentials/connector-credentials.module'
import { CommitTagModule } from './commit-tag/commit-tag.module'
import { CoreModule } from './core/core.module'
import { LoggingModule } from './core/logging/logging.module'
import { LogsApiModule } from './logs-api/logs-api.module'
import { ShutdownDrain } from './core/http/shutdown-drain'
import { ModelGatesShutdown } from './core/model-http/call-gate'
import { ModelBridgeModule } from './core/model-bridge/model-bridge.module'
import { AuthorCoverageModule } from './author-coverage/author-coverage.module'
import { DatabaseModule } from './core/db/database.module'
import { IntegrationSettingsModule } from './core/settings/integration-settings.module'
import { DiagramModule } from './diagram/diagram.module'
import { DocAgentApiModule } from './doc-agent-api/doc-agent-api.module'
import { GatewayModule } from './gateway/gateway.module'
import { SessionModule } from './session/session.module'
import { DiagnosticsModule } from './diagnostics/diagnostics.module'
import { HealthModule } from './health/health.module'
import { KbApiModule } from './kb-api/kb-api.module'
import { MrBffModule } from './mr-bff/mr-bff.module'
import { MrCycleTimeModule } from './mr-cycle-time/mr-cycle-time.module'
import { NotificationModule } from './notification/notification.module'
import { ProjectsModule } from './projects/projects.module'
import { PromptApiModule } from './prompt-api/prompt-api.module'
import { RelayModule } from './relay/relay.module'
import { RequirementModule } from './requirement/requirement.module'
import { TerminalModule } from './terminal/terminal.module'
import { UsersModule } from './users/users.module'
import { EngineShellModule } from './engine/shell/engine-shell.module'
import { PhModule } from './visit/ph/ph.module'
import { LaModule } from './engine/la/la.module'
import { HltModule } from './edges/hlt/hlt.module'
import { StoModule } from './edges/sto/sto.module'
import { StoJobsModule } from './edges/sto/sto-jobs.module'
import { ComponentMetricsModule } from './edges/hlt/component-metrics.module'
import { MgwModule } from './runtime/mgw/mgw.module'
import { ExtPortsModule } from './edges/ext/ports/ext-ports.module'
import { CapModule } from './runtime/cap/cap.module'
import { WfrModule } from './engine/wfr/wfr.module'
import { PkdModule } from './packs/pkd/pkd.module'
import { PktModule } from './packs/pkt/pkt.module'
import { ToolchainApiModule } from './toolchain-api/toolchain-api.module'
import { EngModule } from './engine/eng/eng.module'
import { RnrServerModule } from './runner/rnr/server/rnr-server.module'
import { SwpModule } from './engine/swp/swp.module'
import { DrainModule } from './edges/ext/drain/drain.module'
import { PhPortsModule } from './ph-ports.module'
import { EffectorsModule } from './edges/ext/effectors/effectors.module'
import { HacModule } from './engine/hac/hac.module'
import { JdgModule } from './visit/jdg/jdg.module'
import { VexModule } from './visit/vex/vex.module'
import { CioModule } from './edges/cio/cio.module'
import { SatModule } from './edges/sat/sat.module'

@Module({
  imports: [
    // Nothing is read here: the module takes main.ts's one read of LOG_* when Nest builds it.
    LoggingModule.forRoot(),
    LogsApiModule.forRoot(),
    ConfigModule.forRoot({ isGlobal: true }),
    DatabaseModule,
    // Right after DatabaseModule, on purpose: every @Global module gets the same hook distance, so Nest
    // runs their onModuleInit in scan order. The schema pass must come before any global module (AGT,
    // MGW, CAP, ...) whose onModuleInit touches registered tables.
    EngineShellModule,
    IntegrationSettingsModule,
    DiagramModule,
    DocAgentApiModule,
    ActivityModule,
    AgentModule,
    // UC-OPS-11: the agent register and the one admission service every agent dispatch asks.
    AgtModule,
    AgentRegisterModule,
    AiProviderApiModule,
    IntegrationSettingsApiModule,
    AuthModule,
    CommitTagModule,
    ConnectorCredentialsModule,
    CoreModule,
    AuthorCoverageModule,
    GatewayModule,
    SessionModule,
    DiagnosticsModule,
    HealthModule,
    KbApiModule,
    // Tool-less model calls answered by a local session (design record 2026-10-12-model-bridge).
    ModelBridgeModule,
    MrBffModule,
    MrCycleTimeModule,
    NotificationModule,
    PromptApiModule,
    ProjectsModule,
    RelayModule,
    RequirementModule,
    TerminalModule,
    UsersModule,
    // P1 plugin host (the runtime shell EngineShellModule is imported right after DatabaseModule).
    PhModule,
    // P4 default flow pack: PKD plugins registered with PH (S0..S6).
    PkdModule,
    // P4 toolchain flow pack: PKT plugins (registered at import); the toolchain-runs routes beside it.
    PktModule,
    ToolchainApiModule,
    // P1 loop accounting, health, artifact/ledger store.
    LaModule,
    HltModule,
    StoModule,
    // P6 ops jobs: backup record, erase entry, STO metrics; component metrics export (swp_*, wb_*, ...).
    StoJobsModule,
    ComponentMetricsModule,
    // EXT.ports: outbound wrapper (breaker, retry budget, read cache) and the domain ports.
    ExtPortsModule,
    // P2 workflow registry (WorkflowSource, versions, built-in reseed).
    WfrModule,
    // P2 Run engine (reconcile, Hold, dispatch decision, ENG outbox consumer).
    EngModule,
    // P3 RNR backend side: Attempt tokens (D-13.1) and the :3002 runner endpoints.
    RnrServerModule,
    // P2 sweep (SweepSlot rounds, webhook intake) and EXT.drain (outbox drainer, PH port handles).
    SwpModule,
    DrainModule,
    // P6 EXT Effectors (core/effector/*) + the Run context EXT.drain merges into each Effect.
    EffectorsModule,
    // PH_PORTS: the EXT ports + MGW usage.read handed to PH-hosted Sources/Effectors.
    PhPortsModule,
    // P2 HAC: POST /api/actions (admit pipeline, decision/refusal records) and the Run page/list views.
    HacModule,
    // P3 model gateway (MGW): purpose admission, pseudonyms, lanes, UsageLog, scoped tokens.
    MgwModule,
    // P3 JDG: gate chain, verdictKey, Verdict store, Panel rounds.
    JdgModule,
    // P3 CAP: CapacityPool, Pod / SessionHost Workspaces, image probes, NetworkPolicy, revokeRun.
    CapModule,
    // P3 VEX: Visit leases, phases, Units, Attempts, classify/dispose, Route resolution, runner handler.
    VexModule,
    // P6 edges outside the model: CI observer (CiCause) and the satellites (each behind a kill switch).
    CioModule,
    SatModule,
  ],
  // Default-deny: every route needs a session unless it carries @Public(kind).
  providers: [
    ShutdownDrain,
    ModelGatesShutdown,
    { provide: APP_GUARD, useClass: AuthGuard },
    // After AuthGuard (APP_GUARD providers run in declaration order): enforces @Access('admin').
    { provide: APP_GUARD, useClass: AccessGuard },
  ],
})
export class AppModule {}
