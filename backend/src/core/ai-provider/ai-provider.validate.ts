import type {
  AiProvider,
  AiProviderModel,
  AuthKind,
  ProviderStatus,
  ProviderType,
} from './ai-provider.types'
import { RESERVED_PROVIDER_IDS } from './purposes'

// `models` is an `AiProviderModel[]` by type only. The save routes hand this validator whatever
// `JSON.parse` produced: `clientFields` in `ai-provider.controller.ts` coerces the ARRAY
// (`Array.isArray(body.models) ? body.models : []`) and says nothing about what is inside it. So
// `{"models":[null]}` used to reach `p.models.map((m) => m.modelId)` below and throw a TypeError —
// a 500 for a malformed request, the same defect one level up from the one the array coercion
// closed, and with the same right answer: this file returns errors, it does not throw.
//
// The bad entries are reported rather than quietly dropped in the controller. A request that named
// a model nobody can read should be told so; saving it as a provider with one model fewer than it
// sent is a silent edit of what the client asked for.
// Literal first segments of the gateway routes under /ai-providers (`api/gateway-admin.controller.ts`;
// its spec reads them from the controller). A provider with one of these ids would be shadowed on
// GET/PUT /ai-providers/:id. `prices` is reserved with them for the per-provider price routes.
const ROUTE_SEGMENT_IDS = new Set([
  'routes',
  'state',
  'calls',
  'import-report',
  'settings',
  'gateway-lock',
  'prices',
])

// The values each enum field of a provider may hold (`ai-provider.types.ts`).
const ENUM_FIELDS: readonly (readonly [keyof AiProvider, readonly string[]])[] = [
  ['providerType', ['claude', 'openai', 'openai-compatible', 'local'] satisfies ProviderType[]],
  ['location', ['local', 'cloud'] satisfies AiProvider['location'][]],
  ['status', ['enabled', 'disabled'] satisfies ProviderStatus[]],
  ['authKind', ['bearer', 'token', 'basic'] satisfies AuthKind[]],
]

function isModelShaped(m: unknown): m is AiProviderModel {
  return typeof m === 'object' && m !== null && typeof (m as AiProviderModel).modelId === 'string'
}

// Pure validation for a provider connection (REQ-0030). Returns all errors at once (no throw), like
// the registry's descriptor validator — the service refuses a save that returns any error. A provider
// may be saved as a draft with zero enabled models; once it has ≥1 enabled model, exactly one must be
// the default. Credentials are not validated here (custody is the SecretStore's job).
export function validateProvider(p: AiProvider): string[] {
  const errors: string[] = []

  if (!p.id) errors.push('id is required')
  if (!p.displayName) errors.push('displayName is required')
  if ((RESERVED_PROVIDER_IDS as readonly string[]).includes(p.id)) {
    errors.push(`provider id ${p.id} is reserved`)
  }
  if (ROUTE_SEGMENT_IDS.has(p.id)) {
    errors.push(`provider id ${p.id} is reserved (an /ai-providers route)`)
  }

  // The four enums are `not null` columns, and the save routes pass whatever the body held
  // (`clientFields`): a PUT without `status` reached the insert and came back a 500 (live
  // 2026-11-16, finding m4). Checked here, so a missing or unknown value is the 400 naming it.
  for (const [field, allowed] of ENUM_FIELDS) {
    if (!allowed.includes(p[field] as string)) {
      errors.push(`${field} must be one of ${allowed.join(', ')}`)
    }
  }

  if ((p.providerType === 'openai-compatible' || p.providerType === 'local') && !p.baseUrl) {
    errors.push('baseUrl is required for openai-compatible / local')
  }

  const malformed = p.models.map((m, i) => (isModelShaped(m) ? -1 : i)).filter((i) => i !== -1)
  if (malformed.length > 0) {
    errors.push(
      `each model must be an object with a modelId string — not at: ${malformed.join(', ')}`,
    )
  }
  // The well-formed entries still get every other check, so one junk element does not hide a real
  // problem in the rest of the list.
  const models = p.models.filter(isModelShaped)

  const modelIds = models.map((m) => m.modelId)
  if (new Set(modelIds).size !== modelIds.length) {
    errors.push('model ids must be unique')
  }

  const enabled = models.filter((m) => m.enabled)
  if (enabled.length > 0) {
    if (!p.defaultModelId) {
      errors.push('exactly one enabled model must be the default')
    } else if (!enabled.some((m) => m.modelId === p.defaultModelId)) {
      errors.push('the default model must be an enabled model')
    }
  }

  errors.push(...gatewayFieldErrors(p))
  return errors
}

// The gateway fields are optional; each one that is present must be in range.
function gatewayFieldErrors(p: AiProvider): string[] {
  const errors: string[] = []
  if (p.billing !== undefined && p.billing !== 'paid' && p.billing !== 'free') {
    errors.push('billing must be paid or free')
  }
  if (
    p.warnPct !== undefined &&
    !(Number.isInteger(p.warnPct) && p.warnPct >= 1 && p.warnPct <= 100)
  ) {
    errors.push('warnPct must be an integer from 1 to 100')
  }
  for (const field of ['budgetUsd', 'budgetTokens', 'dayBudgetUsd'] as const) {
    const v = p[field]
    if (v !== undefined && !(typeof v === 'number' && Number.isFinite(v) && v >= 0)) {
      errors.push(`${field} must be a number >= 0`)
    }
  }
  if (p.toolsSupported !== undefined && typeof p.toolsSupported !== 'boolean') {
    errors.push('toolsSupported must be true or false')
  }
  if (p.budgetSince !== undefined && Number.isNaN(Date.parse(String(p.budgetSince)))) {
    errors.push('budgetSince must be an ISO timestamp')
  }
  if (p.proxyUrl !== undefined) errors.push(...proxyUrlErrors(p.proxyUrl))
  return errors
}

// The proxy is stored as plain text and shown on the page, so it may not carry a credential.
function proxyUrlErrors(proxyUrl: unknown): string[] {
  let url: URL
  try {
    url = new URL(String(proxyUrl))
  } catch {
    return ['proxyUrl must be a URL']
  }
  if (url.username || url.password) return ['proxyUrl must not carry a user name or password']
  return /^(https?|socks5?):$/.test(url.protocol) ? [] : ['proxyUrl must be http, https or socks']
}

/** A stored proxy URL as the page may see it: any user name or password replaced. */
export function redactProxyUrl(proxyUrl: string): string {
  try {
    const url = new URL(proxyUrl)
    if (!url.username && !url.password) return proxyUrl
    url.username = 'REDACTED'
    url.password = ''
    return url.href
  } catch {
    return '[unparseable proxy URL]'
  }
}
