import { Injectable, Optional } from '@nestjs/common'
import { isVerificationSafe } from '../model-http/verification'
import { SecretStore } from '../secrets/secret-store'
import { buildRedactor } from '../security/redaction'
import { errorMessage } from '../util/error-message'
import { stripTrailingSlashes } from '../util/trailing-slash'
import { AiProviderService } from './ai-provider.service'
import type { AiProviderView } from './ai-provider.types'

export interface ConnectionTestResult {
  ok: boolean
  latencyMs: number
  error?: string
  /** What an ok result proved: a reachable endpoint, or an endpoint that took the credential. */
  proved?: 'endpoint reachable' | 'credential accepted'
}

const PROBE_TIMEOUT_MS = 10_000
const ERROR_MAX = 300
const ANTHROPIC_BASE = 'https://api.anthropic.com'
const OPENAI_BASE = 'https://api.openai.com/v1'
const ANTHROPIC_VERSION = '2023-06-01'

// The provider test (design R-27): a FREE probe. One `GET` of the provider's model listing, never a
// completion, so the button can be pressed on any account at no cost (T3). 2xx = ok; 401/403 = the
// credential was rejected; 404 on a structurally free provider (loopback or the bridge, I-13) =
// reachable, since local servers often have no listing. "credential accepted" is claimed only when
// the same listing refuses a request without the credential: a public list proves neither key nor
// credit. The error text is redacted (the provider's key) and clipped before it is stored or
// returned (K18). Records the outcome as the provider's health.
@Injectable()
export class AiProviderTester {
  constructor(
    private readonly service: AiProviderService,
    private readonly secrets: SecretStore,
    @Optional() private readonly timeoutMs: number = PROBE_TIMEOUT_MS,
    @Optional() private readonly nowMs: () => number = () => Date.now(),
    @Optional() private readonly nowIso: () => string = () => new Date().toISOString(),
  ) {}

  async test(id: string): Promise<ConnectionTestResult> {
    const view = await this.service.get(id)
    if (!view) {
      return { ok: false, latencyMs: 0, error: `Unknown AI provider: ${id}` }
    }
    const key = this.secrets.has(view.authRef)
      ? this.secrets.resolve(view.authRef).value
      : undefined
    const redact = buildRedactor(key ? [key] : [])
    const start = this.nowMs()
    let result: ConnectionTestResult
    try {
      result = await this.probe(view, key)
    } catch (err) {
      result = { ok: false, latencyMs: 0, error: errorMessage(err) }
    }
    result.latencyMs = this.nowMs() - start
    if (result.error) result.error = redact(result.error).slice(0, ERROR_MAX)
    await this.service.recordHealth(id, {
      lastTestedAt: this.nowIso(),
      lastTestStatus: result.ok ? 'ok' : 'fail',
      lastLatencyMs: result.latencyMs,
      lastError: result.error,
    })
    return result
  }

  private async probe(
    view: AiProviderView,
    key: string | undefined,
  ): Promise<ConnectionTestResult> {
    const claude = view.providerType === 'claude'
    const base = stripTrailingSlashes(view.baseUrl || (claude ? ANTHROPIC_BASE : OPENAI_BASE))
    const url = claude ? `${base}/v1/models` : `${base}/models`
    const res = await this.get(url, claude, key)
    if (res.status >= 200 && res.status < 300) {
      // Only a listing that refuses the same request without the credential proves the credential.
      const open = key ? await this.get(url, claude, undefined) : res
      const guarded = open.status === 401 || open.status === 403
      return {
        ok: true,
        latencyMs: 0,
        proved: guarded ? 'credential accepted' : 'endpoint reachable',
      }
    }
    if (res.status === 401) {
      return { ok: false, latencyMs: 0, error: `credential rejected (401): ${res.body}` }
    }
    // A 403 refuses the request, it does not prove a bad key: Anthropic answers a caller from an
    // unsupported region with 403 "Request not allowed", and a key lacking a permission gets the same.
    if (res.status === 403) {
      return { ok: false, latencyMs: 0, error: `request forbidden (403): ${res.body}` }
    }
    const free = isVerificationSafe(
      { baseUrl: base, proxyUrl: view.proxyUrl },
      process.env.MODEL_BRIDGE_URL,
    )
    if (res.status === 404 && free) return { ok: true, latencyMs: 0, proved: 'endpoint reachable' }
    return { ok: false, latencyMs: 0, error: `HTTP ${res.status}: ${res.body}` }
  }

  private async get(
    url: string,
    claude: boolean,
    key: string | undefined,
  ): Promise<{ status: number; body: string }> {
    const headers: Record<string, string> = claude ? { 'anthropic-version': ANTHROPIC_VERSION } : {}
    if (key && claude) headers['x-api-key'] = key
    if (key && !claude) headers.authorization = `Bearer ${key}`
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(this.timeoutMs) })
      const body = (await res.text()).slice(0, ERROR_MAX * 4)
      return { status: res.status, body }
    } catch (err) {
      // A DOMException, which is not an `Error` in every runtime.
      const timedOut = (err as { name?: unknown } | null)?.name === 'TimeoutError'
      throw new Error(timedOut ? `no answer within ${this.timeoutMs} ms` : errorMessage(err))
    }
  }
}
