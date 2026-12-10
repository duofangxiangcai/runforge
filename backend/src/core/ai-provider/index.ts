// The ONLY file consumers import from core/ai-provider (design P§3.1): the types, the refusal class
// and the injection tokens; `GatewayService` provides MODEL_GATEWAY and MODEL_GATEWAY_ADMIN.
import type Anthropic from '@anthropic-ai/sdk'
import type {
  ChatInput,
  ChatOptions,
  ChatResult,
  ChatUsage,
  TextStreamFn,
} from '../model-http/chat-stream'
import type { AiProvider } from './ai-provider.types'
import type { PurposeId } from './purposes'

export type { PurposeId }

/** @public test-support: the refusal codes a consumer's spec fakes a gateway with */
export { GatewayRefusal, type CallContext, type RefusalCode } from './refusal'
import type { CallContext, GatewayRefusal } from './refusal'

/** The class comes from the purpose. */
export type GatewayCallOptions = Omit<ChatOptions, 'callClass' | 'gate' | 'fetchFn'>

export interface AttemptGrant {
  readonly attemptId: number
  readonly ticketId?: string
  readonly jobRunId?: number
  /** First one = default for unknown model names. */
  readonly purposes: readonly PurposeId[]
  readonly maxTokens?: number
  readonly ttlMs: number
  /** Mint the reviewer token too: the launch runs a Pod-side inner panel. */
  readonly reviewer?: boolean
}

/** A documentation run's grant: an attempt's, with the run's id as the subject (no reviewer). */
export interface RunGrant {
  readonly runId: string
  readonly ticketId?: string
  /** First one = default for unknown model names. */
  readonly purposes: readonly PurposeId[]
  readonly maxTokens?: number
  readonly ttlMs: number
}

/** What an attempt Pod is given; no upstream fact in it but a subscription login's. */
export interface PodModelAccess {
  /** Author token 'aiw1.<payload>.<hmac>'; absent without an agent CLI or with `subscription`. */
  readonly token?: string
  /**
   * In place of `token` when the author purpose is routed to a claude CLI login: that login's
   * subscription token (`claude setup-token`) and the route's model. The author's calls then go from
   * the Pod to Anthropic directly; the reviewer token still goes through the gateway.
   */
  readonly subscription?: { readonly oauthToken: string; readonly model: string }
  /** Reviewer token, only with a Pod-side inner panel. */
  readonly reviewToken?: string
  /** <podBase>/api/ai/v1 */
  readonly openaiBaseUrl: string
  /** <podBase>/api/ai (claude-code appends /v1/messages) */
  readonly anthropicBaseUrl: string
}

import type { ResolvedRoute } from './resolve'

export interface ModelGateway {
  text(ctx: CallContext, input: ChatInput, opts?: GatewayCallOptions): Promise<ChatResult>
  stream(ctx: CallContext, input: ChatInput, opts?: GatewayCallOptions): AsyncIterable<string>
  streamer(ctx: CallContext, opts?: GatewayCallOptions): TextStreamFn
  /** The wire the purpose's current route speaks; lets a consumer pick its runner (outer panel). */
  wireOf(ctx: CallContext): Promise<'openai' | 'anthropic' | 'cli'>
  /** Anthropic SDK client on the loopback pass-through with a per-call internal token. */
  anthropic(ctx: CallContext): { readonly client: Anthropic; readonly model: string }
  /**
   * Allowlisted env for a host-spawned CLI: base URL + internal token, or login-only for 'cli'.
   * `end()` once the child has exited: the token dies with it.
   */
  cliEnv(
    ctx: CallContext,
    cli: 'claude' | 'opencode',
    ttlMs: number,
  ): { env: Record<string, string>; model: string; end(): void }
  /** Admission for a route on a provider with auth_mode 'cli-login': gate 'cli', ledger row at release. */
  admitCli(
    ctx: CallContext,
  ): Promise<{ release(usage: ChatUsage | null, costUsd?: number): Promise<void> }>
  /** Dry run of resolve + budgets, no reservation. */
  check(
    ctx: CallContext,
    estimateTokens?: number,
    opts?: { authorPurpose?: string },
  ): Promise<GatewayRefusal | null>
  /** Key-free, synchronous read of the purpose's resolved route from the in-memory route copy. */
  routeOf(ctx: CallContext): ResolvedRoute | GatewayRefusal
  /** Refuses with 'liveness-unbound' until registerAttemptLiveness ran. */
  grantAttempt(grant: AttemptGrant, podBaseUrl: string): PodModelAccess
  /** The same attempt token with a new `exp` (a requeued Pod); null for anything else. */
  renewAttemptToken(token: string, exp: number): string | null
  /**
   * A documentation run's Pod credentials: the model access `grantAttempt` gives an attempt's author
   * (k 'run'), plus `runToken`, which names the run and no purpose, so it cannot call a model: the
   * credential of the run's own routes. Both die with the run (RunLiveness) or at `exp`. Refuses
   * with 'liveness-unbound' until bindRunLiveness ran.
   */
  grantRun(grant: RunGrant, podBaseUrl: string): PodModelAccess & { runToken: string }
  /** The docs-run registry; without it every run token is invalid (fail closed). */
  bindRunLiveness(port: RunLiveness): void
  /** Drops a settled run's token budget scope (`run:<runId>`); its token is dead by then. */
  forgetRun(runId: string): void
  /** Called once by HarnessModule.onModuleInit; replaces DI across modules. */
  registerAttemptLiveness(port: AttemptLiveness): void
  /**
   * A session host's token (k 'host'), live while the bound HostLiveness reports the host. Refuses
   * with 'liveness-unbound' until bindHostLiveness ran. `podBaseUrl` as for grantAttempt.
   */
  grantHost(
    host: string,
    purposes: PurposeId[],
    ttlMs: number,
    podBaseUrl: string,
  ): { token: string; anthropicBaseUrl: string }
  /** The session-host registry; without it every host token is invalid (fail closed). */
  bindHostLiveness(port: HostLiveness): void
  /** Which configured provider's key, if any, occurs in text (exact value or base64). Never returns a key. */
  keyMatcher(text: string): string | null
}

// Defined beside the service, so the module's provider list does not import this file (a cycle).
export { MODEL_GATEWAY, MODEL_GATEWAY_ADMIN } from './gateway.service'

/** A provider row the env importer creates, marked imported, `location = 'cloud'` (design P§3.11). */
export type ImportedProvider = Pick<
  AiProvider,
  'id' | 'displayName' | 'providerType' | 'baseUrl' | 'authKind' | 'models' | 'defaultModelId'
> &
  Partial<Pick<AiProvider, 'billing' | 'toolsSupported' | 'authMode'>>

/** One line of the key-free import report (the old answer is projected, never stored raw). */
export interface ImportReportEntry {
  /** A purpose id, or `provider:<id>` for a provider row the import created or kept. */
  readonly purposeId: PurposeId
  readonly oldAnswer: string
  readonly route?: string
  readonly equal?: boolean
  readonly note?: string
}

/** Today's answer for one purpose, key-free (`projectOldAnswer`); null = today's code served nothing. */
export interface ImportPlanEntry {
  readonly purposeId: PurposeId
  readonly old: { providerId: string; baseUrlOrigin: string; model: string } | null
  /** Why the old answer is null, or why the import left a served purpose unassigned. */
  readonly note?: string
}

/** Narrow write port for the env importer: the importer builds the plan, the module applies it. */
export interface EnvImportPlan {
  readonly providers: readonly ImportedProvider[]
  /** Sealed via the credential store, never stored raw. */
  readonly credentials: readonly { providerId: string; value: string }[]
  /** Group and member routes; never `'*'`. */
  readonly routes: readonly { purposeId: PurposeId; providerId: string; modelId: string }[]
  readonly report: readonly ImportPlanEntry[]
}

export interface ModelGatewayAdmin {
  isInstanceHolder(): boolean
  importedAt(): Promise<Date | null>
  /** The stored report: later boots compare it with the env (design P§3.11, "warn when env differs"). */
  importReport(): Promise<{ importedAt: string | null; entries: ImportReportEntry[] }>
  /**
   * One transaction; never overwrites (existing ids, credentials and routes stay, noted
   * `kept-existing`); sets imported_at and import_report. A second call returns the stored report.
   */
  applyImport(plan: EnvImportPlan): Promise<readonly ImportReportEntry[]>
}

/** Port the harness registers through registerAttemptLiveness. */
export interface AttemptLiveness {
  isLive(attemptId: number): Promise<boolean>
  /** Attempts in occupying states whose CLI is not 'none' and whose token has not expired. */
  running(): Promise<number>
}

/** Port the harness binds through bindHostLiveness: the session hosts registered now. */
export interface HostLiveness {
  isLive(host: string): boolean
}

/** Port the docs-run runtime binds through bindRunLiveness: the runs not yet settled. */
export interface RunLiveness {
  isLive(runId: string): boolean
}

// The pass-through paths, for the body reader in `bootstrap.ts`.
export {
  GATEWAY_CHAT_COMPLETIONS,
  GATEWAY_COUNT_TOKENS,
  GATEWAY_MESSAGES,
  MODEL_GATEWAY_MAX_BYTES,
  MODEL_GATEWAY_ROUTE,
} from './passthrough'

export { PURPOSES, SPAWN_MAX_TOKENS_DEFAULT, declOf } from './purposes'
export { AiProviderModule } from './ai-provider.module'
export { ANTHROPIC_AUTH_REF } from './ai-provider-credential.store'

// For read-only consumers that report on the module (Settings → Diagnostics): the provider list and
// its free reachability test as injection tokens, and the views they return.
export { AiProviderService } from './ai-provider.service'
export { AiProviderTester } from './ai-provider.tester'
export type { ConnectionTestResult } from './ai-provider.tester'
export type { AiProviderView, GatewayStateView } from './ai-provider.types'
export type { GatewayService } from './gateway.service'
