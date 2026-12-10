// AI provider access management types (REQ-0030 / DESIGN-0030), mirrored from the backend's
// `AiProviderView`. The credential is NEVER returned by the API — only `credentialSet: boolean` — so
// it has no place on these read types; it travels only on create / PUT-credential request bodies.

export type ProviderType = 'claude' | 'openai' | 'openai-compatible' | 'local'
export type AuthKind = 'bearer' | 'token' | 'basic'
export type ProviderStatus = 'enabled' | 'disabled'
export type ProviderLocation = 'local' | 'cloud'

export interface AiProviderModel {
  modelId: string
  displayName: string
  enabled: boolean
  contextWindow?: number
  maxOutputTokens?: number
  tags?: string[]
}

export interface AiProviderView {
  id: string
  displayName: string
  providerType: ProviderType
  baseUrl?: string
  location: ProviderLocation
  status: ProviderStatus
  builtin: boolean
  authRef: string
  authKind: AuthKind
  defaultModelId?: string
  models: AiProviderModel[]
  tags: string[]
  lastTestedAt?: string
  lastTestStatus?: 'ok' | 'fail'
  lastLatencyMs?: number
  lastError?: string
  updatedAt: string
  updatedBy: string
  credentialSet: boolean
  // Model gateway fields (all optional: a row an older build wrote carries none). `blocked*`,
  // `imported` and `authMode` are server-set and never sent back.
  billing?: 'paid' | 'free'
  toolsSupported?: boolean
  proxyUrl?: string
  budgetUsd?: number
  budgetTokens?: number
  budgetSince?: string
  dayBudgetUsd?: number
  warnPct?: number
  blockedReason?: string
  blockedAt?: string
  imported?: boolean
  authMode?: 'cli-login'
}

// The write payload for create/update. Server-derived fields (`authRef`, `builtin`, `updatedAt`,
// `updatedBy`, and all `last*` health fields) are deliberately omitted — the server ignores them.
// `credential` is write-only and optional (sent on create or via the dedicated credential endpoint).
export interface AiProviderInput {
  // Names the provider on create only. On update the path id wins and this one is ignored, so a
  // provider cannot be renamed.
  id: string
  displayName: string
  providerType: ProviderType
  baseUrl?: string
  location: ProviderLocation
  // Honoured by the backend `save`, except for a built-in: that one stays 'enabled' whatever is sent
  // here, without an error. New providers default to 'enabled'; re-enabling sends 'enabled' here.
  status: ProviderStatus
  authKind: AuthKind
  defaultModelId?: string
  models: AiProviderModel[]
  tags: string[]
  credential?: string
  // Client-writable gateway fields; `null` clears one on update.
  billing?: 'paid' | 'free'
  toolsSupported?: boolean
  proxyUrl?: string | null
  budgetUsd?: number | null
  budgetTokens?: number | null
  budgetSince?: string | null
  dayBudgetUsd?: number | null
  warnPct?: number | null
}

export interface TestResult {
  ok: boolean
  latencyMs: number
  error?: string
  /** What an ok result proved: a reachable endpoint, or an endpoint that took the credential. */
  proved?: 'endpoint reachable' | 'credential accepted'
}

// ---- the gateway page: mirrored from the backend's `ai-provider.types.ts` ----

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

/** The refusal vocabulary a gateway write or call can answer (`refusal.ts`). */
export type RefusalCode =
  | 'purpose-unassigned'
  | 'provider-disabled'
  | 'model-disabled'
  | 'credential-missing'
  | 'price-missing'
  | 'wire-mismatch'
  | 'local-only'
  | 'paid-call-denied'
  | 'token-invalid'
  | 'token-scope'
  | 'gateway-secret-missing'
  | 'budget-account'
  | 'budget-day'
  | 'budget-attempt'
  | 'upstream-exhausted'
  | 'upstream-refused'
  | 'upstream-unavailable'
  | 'rate-limited'
  | 'shutting-down'
  | 'not-independent' // reviewer or judge resolves to the author's or worker's model
  | 'upstream-credential-rejected' // upstream 401: blocks the provider like a 402
  | 'ledger-unavailable' // the admission INSERT failed
  | 'gateway-instance-busy' // another backend holds the schema's gateway lock
  | 'liveness-unbound' // no attempt-liveness port registered: no attempt token

/** A stored route (`routes.ts`): what a route write answers with. */
export interface RouteRow {
  purposeId: string
  providerId: string
  modelId: string
  prevProviderId: string | null
  prevModelId: string | null
  imported: boolean
}

/** One line of the env-import report (`GET /ai-providers/import-report`). */
export interface ImportReportEntry {
  purposeId: string
  oldAnswer: string
  route?: string
  equal?: boolean
  note?: string
}
