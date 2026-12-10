// The AI provider manager's data model (REQ-0030 / DESIGN-0030). A *provider connection* is an
// editable, persisted agent-axis descriptor (REQ-0020) made runtime-configurable, plus a write-only
// credential (held by `authRef` in the SecretStore — never inlined here) and an enabled-model list
// with one default. Each enabled model projects to one agent descriptor (`provider-descriptor.ts`),
// so every enabled model becomes a bindable agent in the existing catalog (REQ-0015).

export type ProviderType = 'claude' | 'openai' | 'openai-compatible' | 'local'
export type AuthKind = 'bearer' | 'token' | 'basic'
export type ProviderStatus = 'enabled' | 'disabled'

export interface AiProviderModel {
  modelId: string // the provider's model name, e.g. claude-opus-4-8, gpt-4o, llama3.1
  displayName: string
  enabled: boolean
  contextWindow?: number
  maxOutputTokens?: number
  tags?: string[]
}

export interface AiProvider {
  id: string // stable slug, also the descriptor-id prefix (`<id>:<modelId>`)
  displayName: string
  providerType: ProviderType
  baseUrl?: string // endpoint; required for openai-compatible / local
  location: 'local' | 'cloud'
  status: ProviderStatus
  builtin: boolean // true = the protected platform default (current Claude); no delete/disable
  authRef: string // credential reference (e.g. `aiprovider/<id>`) — NEVER the value
  authKind: AuthKind
  defaultModelId?: string // one enabled model marked default (representative + test target)
  models: AiProviderModel[]
  tags: string[]
  // Health — read-only, set by the connection tester (REQ-0030 §test).
  lastTestedAt?: string
  lastTestStatus?: 'ok' | 'fail'
  lastLatencyMs?: number
  lastError?: string
  updatedAt: string
  updatedBy: string
  // Model gateway fields (gateway design record §5, `gateway-ddl.ts`). Optional: a row the previous
  // build wrote reads back with the column defaults, and a save that does not carry one keeps the
  // stored value. `billing` books cost only; verification mode never trusts it.
  billing?: 'paid' | 'free'
  toolsSupported?: boolean
  proxyUrl?: string
  budgetUsd?: number // account budget since `budgetSince`
  budgetTokens?: number
  budgetSince?: string // ISO timestamp
  dayBudgetUsd?: number
  warnPct?: number // 1..100, the share of a budget at which the page warns
  blockedReason?: string // set by an upstream 402/401 until Re-check or a person clears it
  blockedAt?: string // ISO timestamp
  imported?: boolean // created by the env importer
  authMode?: 'cli-login' // a subscription-login CLI provider: no HTTP agent descriptor
}

// What the API returns toward a client: the provider WITHOUT any credential value — only whether one
// is set. (The credential lives in the SecretStore by `authRef` and is never serialized out.)
export type AiProviderView = AiProvider & { credentialSet: boolean }

// The health a connection test records back onto a provider.
export interface ProviderHealth {
  lastTestedAt: string
  lastTestStatus: 'ok' | 'fail'
  lastLatencyMs: number
  lastError?: string
}

// ---- the gateway page (`/ai-providers/routes`, `/state`, `/calls`, prices; design P§3.10, P§3.16) ----

/** One row of the Routes tab: the default `*`, a `group:<name>` row, or a purpose. */
export interface GatewayRouteView {
  id: string
  kind: 'default' | 'group' | 'purpose'
  labelKey: string
  group?: string
  wire?: 'text' | 'openai' | 'anthropic'
  tools?: boolean
  /** Slice 1: a purpose still routed by environment is shown, never written. */
  readOnly: boolean
  /** The row's own route, when it has one. */
  own: {
    providerId: string
    modelId: string
    prevProviderId: string | null
    prevModelId: string | null
    imported: boolean
  } | null
  /** The chain entry that serves a row without its own route: a parent tier, `group:<g>` or `*`. */
  inheritedFrom: string | null
  /** The route that serves the row now (own or inherited). */
  route: { providerId: string; modelId: string } | null
  /**
   * `ok`, `not configured`, `routed by environment` or `refused: <code>`; a default or group row
   * also `partial` (some members it serves refused) or `refused: <codes>` (all of them).
   */
  state: string
  /** The refusal's message, for a refused row; for a default or group row, its members' reasons. */
  detail?: string
  /** An env-routed row: the route the env import recorded, when there is one. */
  envRoute?: string
}

/** A budget counter as the state strip shows it. */
export interface GatewayBudgetView {
  key: string
  scope: 'account' | 'day' | 'attempt'
  providerId?: string
  spentTokens: number
  spentUsd: number
  reservedTokens: number
  reservedUsd: number
  limitTokens?: number
  limitUsd?: number
  warnPct?: number
}

/** The state strip payload (`GET /ai-providers/state`). */
export interface GatewayStateView {
  instance: {
    holder: boolean
    lock: { hostPid: string; backendPid: number; heartbeatAt: string } | null
  }
  shuttingDown: boolean
  /** `mode`: the page switch; `lock`: what enforces verification now (`db`, `env`, `jest`). */
  verification: { mode: boolean; lock: 'db' | 'env' | 'jest' | null }
  tokenSecretMissing: boolean
  /** Requests answered `token-invalid` in the last hour (no ledger rows for them, I-06). */
  invalidTokensLastHour: number
  /** Unknown top-level body fields the pass-through forwarded since boot (E4-4-6). */
  unknownBodyFields: number
  importedAt: string | null
  blocked: { providerId: string; reason: string; at?: string }[]
  budgets: GatewayBudgetView[]
  today: { spentUsd: number; incomplete: boolean }
  unassignedUsed: string[]
  unpricedPaidRoutes: { routeId: string; providerId: string; modelId: string }[]
  cloudMarkedFree: string[]
  envRoutedPurposes: number
  /** Refusals the ledger could not take (in-memory ring only). */
  unwrittenRefusals: number
  readiness: { inFlight: Record<string, number>; runningAttempts: number | null; ready: boolean }
}

/** One line of the refusal / call list (`GET /ai-providers/calls`). */
export interface GatewayCallView {
  at: string
  purpose: string
  callerKind: string
  callerRef: string
  ticketId?: string | null
  attemptId?: number | null
  providerId?: string | null
  modelId?: string | null
  outcome: string
  reason?: string | null
  detail?: string | null
  /** False for a refusal only the in-memory ring holds. */
  written: boolean
}

/** A model's prices in USD per million tokens (`PUT /ai-providers/:id/prices`). */
export interface GatewayModelPrice {
  modelId: string
  inPerM: number
  outPerM: number
  cachedPerM?: number
}
