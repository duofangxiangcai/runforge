import {
  DEFAULT_OPENCODE_PROVIDER,
  OPENCODE_API_KEY_ENV,
  OPENCODE_PROVIDER_ENV,
} from '../../runtime/agt/cli/credential-env'
import type { RouteResult } from '../model-http/route'
import { MODEL_BRIDGE_TOKEN_ENV, MODEL_BRIDGE_URL_ENV } from '../model-bridge/model-bridge'

/**
 * Where an opencode-style model id (`<provider>/<model>`) is served over HTTP. The base URLs are the
 * `api` entries of opencode's own provider catalogue (pinned `opencode-ai` 1.18.11); all three serve
 * OpenAI-compatible chat completions. Design record:
 * docs/superpowers/specs/2026-10-10-backend-model-calls-over-http-design.md.
 */
export const HTTP_PROVIDERS: Readonly<Record<string, string>> = {
  openrouter: 'https://openrouter.ai/api/v1',
  opencode: 'https://opencode.ai/zen/v1',
  'opencode-go': 'https://opencode.ai/zen/go/v1',
}

/**
 * Which model prefixes a key of a provider serves, where that is more than its own name: opencode
 * keeps the credential for `opencode/...` models under its `opencode-go` entry, so an `opencode-go`
 * key serves both. Not yet confirmed by a live call on the `opencode` base URL.
 */
const KEY_SERVES: Readonly<Record<string, readonly string[]>> = {
  'opencode-go': ['opencode-go', 'opencode'],
}

/**
 * The HTTP route of a model id, or the reason there is none.
 *
 * The credential rule is opencode's: `HARNESS_OPENCODE_API_KEY` belongs to the provider
 * `HARNESS_OPENCODE_PROVIDER` names. A model on another provider is refused here rather than sent
 * with a key that provider never issued, which would fail every call with a 401.
 */
export function resolveHttpModel(
  modelId: string,
  env: (k: string) => string | undefined = (k) => process.env[k],
): RouteResult {
  const id = modelId.trim()
  const slash = id.indexOf('/')
  const providerId = slash > 0 ? id.slice(0, slash) : ''
  const apiModel = slash > 0 ? id.slice(slash + 1) : ''
  // `bridge/<model>`: the local session behind the model bridge, with the bridge's own bearer.
  if (providerId === 'bridge' && apiModel !== '') {
    const bridgeUrl = env(MODEL_BRIDGE_URL_ENV)?.trim()
    const token = env(MODEL_BRIDGE_TOKEN_ENV)?.trim()
    if (!bridgeUrl || !token)
      return {
        ok: false,
        reason: `model "${modelId}" is on the model bridge, but ${MODEL_BRIDGE_URL_ENV} or ${MODEL_BRIDGE_TOKEN_ENV} is unset`,
      }
    return { ok: true, route: { providerId, baseUrl: bridgeUrl, apiModel, apiKey: token } }
  }
  const baseUrl = HTTP_PROVIDERS[providerId]
  if (baseUrl === undefined || apiModel === '') {
    return {
      ok: false,
      reason:
        `model "${modelId}" names no HTTP provider this backend knows ` +
        `(${Object.keys(HTTP_PROVIDERS).join(', ')})`,
    }
  }
  const apiKey = env(OPENCODE_API_KEY_ENV)?.trim()
  if (!apiKey) return { ok: false, reason: `${OPENCODE_API_KEY_ENV} is empty` }
  const keyProvider = env(OPENCODE_PROVIDER_ENV)?.trim() || DEFAULT_OPENCODE_PROVIDER
  if (!(KEY_SERVES[keyProvider] ?? [keyProvider]).includes(providerId)) {
    return {
      ok: false,
      reason:
        `model "${modelId}" is on ${providerId}, but ${OPENCODE_API_KEY_ENV} belongs to ` +
        `${keyProvider} (${OPENCODE_PROVIDER_ENV})`,
    }
  }
  return { ok: true, route: { providerId, baseUrl, apiModel, apiKey } }
}
