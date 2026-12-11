import { createHmac, timingSafeEqual } from 'node:crypto'
import { verifyGitlabWebhookToken } from '../../../core/gitlab/webhook-auth'
import { sha256Hex } from '../../../core/util/sha256'

// WebhookVerifier (EXT §2.4, §4.9, D-13.2): called by SWP's ingest endpoint before any webhook_inbox
// insert. The secrets never leave EXT: the verifier gets a lookup, not the values' owner. Deny by
// default: an unset secret or a missing header is a rejection.

export type WebhookSource = 'gitlab' | 'jira' | 'erpnext' | 'kb'

export type VerifyResult =
  | { ok: true; dedupeKey: string; eventAt?: string }
  | { ok: false; reason: 'missing' | 'mismatch' | 'unknown-source' }

export interface WebhookRejectionSink {
  raise(
    subject: string,
    cause: 'webhook-auth-failing',
    evidence: Record<string, unknown>,
  ): Promise<unknown>
}

const ALERT_REJECTIONS = 10
const ALERT_WINDOW_MS = 10 * 60_000

const header = (h: Record<string, string>, name: string): string | undefined => {
  const v = h[name.toLowerCase()]
  return typeof v === 'string' && v.length > 0 ? v : undefined
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

function parse(raw: Buffer): Record<string, unknown> {
  try {
    const v = JSON.parse(raw.toString('utf8')) as unknown
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

export class WebhookVerifier {
  private readonly rejections = new Map<WebhookSource, number[]>()
  // wb_webhook_rejected_total{source,reason} (EXT §8).
  readonly rejectedTotal = new Map<string, number>()

  constructor(
    private readonly secretOf: (source: WebhookSource) => string | undefined,
    private readonly health: WebhookRejectionSink | null = null,
    private readonly now: () => number = Date.now,
  ) {}

  verify(source: WebhookSource, headers: Record<string, string>, rawBody: Buffer): VerifyResult {
    const r = this.check(source, headers, rawBody)
    if (!r.ok) this.reject(source, r.reason)
    return r
  }

  private check(source: WebhookSource, h: Record<string, string>, raw: Buffer): VerifyResult {
    const secret = this.secretOf(source)
    switch (source) {
      case 'gitlab': {
        const token = header(h, 'x-gitlab-token')
        if (!token || !secret) return { ok: false, reason: 'missing' }
        if (!verifyGitlabWebhookToken(secret, token)) return { ok: false, reason: 'mismatch' }
        // A GitLab resend keeps Idempotency-Key but carries a NEW event UUID (observed live), so the
        // key wins; the UUID is the fallback, the body hash the last resort.
        return {
          ok: true,
          dedupeKey:
            header(h, 'idempotency-key') ?? header(h, 'x-gitlab-event-uuid') ?? sha256Hex(raw),
        }
      }
      case 'jira': {
        const sig = header(h, 'x-hub-signature')
        if (!sig || !secret) return { ok: false, reason: 'missing' }
        const want = 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex')
        if (!safeEqual(sig, want)) return { ok: false, reason: 'mismatch' }
        const b = parse(raw)
        const issue = b.issue as { id?: unknown } | undefined
        const at =
          typeof b.timestamp === 'number' || typeof b.timestamp === 'string'
            ? String(b.timestamp)
            : undefined
        return {
          ok: true,
          dedupeKey: `${String(b.webhookEvent ?? '')}:${String(issue?.id ?? '')}:${at ?? sha256Hex(raw)}`,
          ...(at ? { eventAt: at } : {}),
        }
      }
      case 'erpnext': {
        const sig = header(h, 'x-frappe-webhook-signature')
        if (!sig || !secret) return { ok: false, reason: 'missing' }
        const want = createHmac('sha256', secret).update(raw).digest('base64')
        if (!safeEqual(sig, want)) return { ok: false, reason: 'mismatch' }
        return { ok: true, dedupeKey: sha256Hex(raw) }
      }
      case 'kb': {
        // KB events are GitLab wiki hooks (X-Gitlab-Token) or a bearer from another sender.
        const auth = header(h, 'authorization')
        const token = auth?.startsWith('Bearer ') ? auth.slice(7) : header(h, 'x-gitlab-token')
        if (!token || !secret) return { ok: false, reason: 'missing' }
        if (!verifyGitlabWebhookToken(secret, token)) return { ok: false, reason: 'mismatch' }
        const b = parse(raw)
        const id = typeof b.id === 'string' || typeof b.id === 'number' ? String(b.id) : undefined
        return {
          ok: true,
          dedupeKey:
            header(h, 'idempotency-key') ??
            header(h, 'x-gitlab-event-uuid') ??
            id ??
            sha256Hex(raw),
        }
      }
      default:
        return { ok: false, reason: 'unknown-source' }
    }
  }

  private reject(source: WebhookSource, reason: string): void {
    const k = `${source}:${reason}`
    this.rejectedTotal.set(k, (this.rejectedTotal.get(k) ?? 0) + 1)
    const now = this.now()
    const list = (this.rejections.get(source) ?? []).filter((t) => now - t < ALERT_WINDOW_MS)
    list.push(now)
    this.rejections.set(source, list)
    if (list.length >= ALERT_REJECTIONS && this.health) {
      void this.health.raise(`webhook:${source}`, 'webhook-auth-failing', {
        rejections: list.length,
        windowMin: 10,
      })
    }
  }
}
