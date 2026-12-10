// Per-call route resolution (design P§3.4): pin, then the route chain, then the checks a call must
// pass before an upstream is touched. Pure: every input arrives in `ResolveDeps`, so the next call
// after a route write sees the write and a spec needs no database. The instance lock and the
// budgets are the gateway service's checks, not this file's.
import type { AiProvider } from './ai-provider.types'
import {
  INDEPENDENCE_PAIRS,
  RESERVED_PROVIDER_IDS,
  declOf,
  purposeChain,
  type PurposeDecl,
} from './purposes'
import { GatewayRefusal, type CallContext, type RefusalCode } from './refusal'
import type { RouteRow } from './routes'

export type RouteWire = 'openai' | 'anthropic' | 'cli'

export interface ResolvedRoute {
  readonly providerId: string
  readonly modelId: string
  /** '<providerId>/<modelId>', stored and shown. */
  readonly model: string
  /** '<baseUrlOrigin>|<modelId>', compared: two provider rows on one upstream are one model. */
  readonly upstream: string
  readonly wire: RouteWire
  readonly baseUrl: string
  readonly billing: 'paid' | 'free'
  /** Set when the route came from a `group:<name>` row. */
  readonly viaGroup?: string
}

export interface ResolveDeps {
  readonly providers: { get(id: string): AiProvider | undefined }
  hasCredential(providerId: string): boolean
  readonly routes: { get(id: string): RouteRow | undefined }
  /** Verification mode (Task 2.6): refuses a route that is not structurally free. */
  verification?(route: ResolvedRoute, provider: AiProvider | undefined): GatewayRefusal | null
}

const ANTHROPIC_ORIGIN = 'https://api.anthropic.com'
const OPENAI_ORIGIN = 'https://api.openai.com'

const refuse = (code: RefusalCode, message: string): GatewayRefusal =>
  new GatewayRefusal(code, message)

function wireOfProvider(p: AiProvider): RouteWire {
  if (p.authMode === 'cli-login') return 'cli'
  return p.providerType === 'claude' ? 'anthropic' : 'openai'
}

/**
 * The wires a purpose may be routed to. A `text` purpose takes any of them: on a login CLI the
 * KB/TextGen seam (`selectStreamer`) runs the `claude` CLI tool-less, as a host with that CLI and no
 * API key answered before the gateway, so the env import's route for such a host resolves (P-8).
 */
export function allowedWires(decl: PurposeDecl): readonly RouteWire[] {
  if (decl.wires) return decl.wires
  return decl.wire === 'text' ? ['openai', 'anthropic', 'cli'] : [decl.wire]
}

// What an operator picks on /ai-providers to get each wire. The Routes tab shows a wire-mismatch's
// message as the row's reason, so it names the fix and not only the fault.
const WIRE_FIX: Record<RouteWire, string> = {
  anthropic: 'a claude-type provider (anthropic wire)',
  cli: 'a claude CLI login (cli wire)',
  openai: 'an OpenAI-compatible provider (openai wire)',
}

const wireMismatch = (purpose: string, wire: RouteWire, decl: PurposeDecl): GatewayRefusal =>
  refuse(
    'wire-mismatch',
    `${purpose} cannot be served over the ${wire} wire; route it to ` +
      allowedWires(decl)
        .map((w) => WIRE_FIX[w])
        .join(' or '),
  )

function originOf(p: AiProvider): string {
  if (!p.baseUrl) return p.providerType === 'claude' ? ANTHROPIC_ORIGIN : OPENAI_ORIGIN
  try {
    return new URL(p.baseUrl).origin
  } catch {
    return p.baseUrl
  }
}

function findRow(
  purpose: string,
  deps: ResolveDeps,
): { row: RouteRow; viaGroup?: string } | undefined {
  for (const id of purposeChain(purpose)) {
    const row = deps.routes.get(id)
    if (row) return { row, viaGroup: id.startsWith('group:') ? id.slice(6) : undefined }
  }
  return undefined
}

function resolveRow(
  ctx: CallContext,
  deps: ResolveDeps,
  providerId: string,
  modelId: string,
  viaGroup: string | undefined,
): ResolvedRoute | GatewayRefusal {
  const decl = declOf(ctx.purpose)
  const model = `${providerId}/${modelId}`
  if ((RESERVED_PROVIDER_IDS as readonly string[]).includes(providerId)) {
    // The in-process mock: no row, no network. Only for tool-less text purposes.
    if (decl?.wire !== 'text' || decl.tools) {
      return refuse('wire-mismatch', `${providerId} serves only tool-less text purposes`)
    }
    return {
      providerId,
      modelId,
      model,
      upstream: `${providerId}|${modelId}`,
      wire: 'openai',
      baseUrl: '',
      billing: 'free',
      viaGroup,
    }
  }
  const p = deps.providers.get(providerId)
  if (p?.status !== 'enabled') {
    return refuse('provider-disabled', `provider ${providerId} is missing or disabled`)
  }
  if (!p.models.some((m) => m.modelId === modelId && m.enabled)) {
    return refuse('model-disabled', `model ${model} is missing or disabled`)
  }
  // A local OpenAI-compatible server may run without a key; the login CLI holds its own.
  const keyless = p.providerType === 'local' || p.authMode === 'cli-login'
  if (!keyless && !deps.hasCredential(providerId)) {
    return refuse('credential-missing', `provider ${providerId} has no credential`)
  }
  const wire = wireOfProvider(p)
  if (decl && !allowedWires(decl).includes(wire)) {
    return wireMismatch(ctx.purpose, wire, decl)
  }
  if (decl?.tools && p.toolsSupported === false) {
    return refuse('wire-mismatch', `${ctx.purpose} needs tools; ${providerId} has none`)
  }
  return {
    providerId,
    modelId,
    model,
    upstream: `${originOf(p)}|${modelId}`,
    wire,
    baseUrl: p.baseUrl ?? '',
    billing: p.billing ?? 'paid',
    viaGroup,
  }
}

/** True when `purpose` is a reviewer of a pair whose author purpose matches `authorPurpose`. */
function isReviewerOf(purpose: string, authorPurpose: string): boolean {
  const id = declOf(purpose)?.id
  return INDEPENDENCE_PAIRS.some(
    (pair) =>
      !pair.author.startsWith('group:') &&
      id !== undefined &&
      pair.reviewer.includes(id) &&
      (authorPurpose === pair.author || authorPurpose.startsWith(`${pair.author}:`)),
  )
}

/** The provider and model a call is pinned to, or the row its purpose is assigned to. */
function routeTarget(
  ctx: CallContext,
  deps: ResolveDeps,
): { providerId: string; modelId: string; viaGroup?: string } | GatewayRefusal {
  if (ctx.pin) return { providerId: ctx.pin.providerId, modelId: ctx.pin.modelId }
  const hit = findRow(ctx.purpose, deps)
  if (!hit) return refuse('purpose-unassigned', `no route for ${ctx.purpose}`)
  return { providerId: hit.row.providerId, modelId: hit.row.modelId, viaGroup: hit.viaGroup }
}

/** Independence: only a reviewer call that names its attempt's author purpose (replay names none). */
function independenceRefusal(
  ctx: CallContext,
  deps: ResolveDeps,
  authorPurpose: string | undefined,
  route: ResolvedRoute,
): GatewayRefusal | null {
  if (!authorPurpose || !isReviewerOf(ctx.purpose, authorPurpose)) return null
  const author = resolve({ purpose: authorPurpose }, deps)
  if (author instanceof GatewayRefusal || author.upstream !== route.upstream) return null
  return refuse('not-independent', `${ctx.purpose} resolves to the model of the author`)
}

export function resolve(
  ctx: CallContext,
  deps: ResolveDeps,
  opts: { authorPurpose?: string } = {},
): ResolvedRoute | GatewayRefusal {
  const target = routeTarget(ctx, deps)
  if (target instanceof GatewayRefusal) return target
  const { providerId, modelId, viaGroup } = target
  const route = resolveRow(ctx, deps, providerId, modelId, viaGroup)
  if (route instanceof GatewayRefusal) return route

  const notIndependent = independenceRefusal(ctx, deps, opts.authorPurpose, route)
  if (notIndependent) return notIndependent
  const provider = deps.providers.get(providerId)
  if (ctx.localOnly && provider !== undefined && provider.location !== 'local') {
    return refuse('local-only', `${ctx.purpose} is local-only; ${providerId} is not local`)
  }
  const verdict = deps.verification?.(route, provider)
  if (verdict) return verdict
  if (provider?.blockedReason) {
    const code =
      provider.blockedReason === 'upstream-credential-rejected'
        ? 'upstream-credential-rejected'
        : 'upstream-exhausted'
    return refuse(code, `provider ${providerId} is blocked: ${provider.blockedReason}`)
  }
  return route
}
