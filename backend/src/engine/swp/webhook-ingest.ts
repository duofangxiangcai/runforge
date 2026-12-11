import type { Pool } from 'pg'
import { notify, withTransaction } from '../shell'
import type { WebhookSource } from './swp.types'

// Webhook receipt (SWP §1.6, §3.2, §7.3, D-13.2). Verify first: nothing reaches webhook_inbox
// without a verified token or signature (SI-10). Then one insert transaction: dedupe on
// (source, dedupe_key), refuse an older delivery by the per-object high-water mark, set `wake` on
// the matching slots and NOTIFY sweep_wake. The payload is kept for audit only; the sweep re-reads
// the source, so a webhook only accelerates (SI-1).

// EXT §2.4 WebhookVerifier.verify, as SWP calls it.
export type VerifyResult =
  | { ok: true; dedupeKey: string; eventAt?: string }
  | { ok: false; reason: 'missing' | 'mismatch' | 'unknown-source' }

export interface WebhookVerifierLike {
  verify(source: WebhookSource, headers: Record<string, string>, rawBody: Buffer): VerifyResult
}

export interface IngestResult {
  status: 202 | 200 | 401 | 400
  inboxId?: number
  reason?: string
}

interface ObjectId {
  ref: string
  seq: number | null
  match: { repo?: string; ticket?: string }
}

const epoch = (v: unknown): number | null => {
  if (typeof v !== 'string' && typeof v !== 'number') return null
  const t = typeof v === 'number' ? v : Date.parse(v)
  return Number.isFinite(t) ? t : null
}
const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.length > 0 ? v : typeof v === 'number' ? String(v) : undefined

// Object identity and version, read off the payload the way the old trigger controller did.
export function objectOf(source: WebhookSource, b: Record<string, unknown>): ObjectId {
  if (source === 'gitlab') {
    const kind = str(b.object_kind) ?? 'event'
    const project = str((b.project as Record<string, unknown> | undefined)?.path_with_namespace)
    const attrs = (b.object_attributes ?? {}) as Record<string, unknown>
    const id = kind === 'merge_request' ? str(attrs.iid) : str(attrs.id)
    const ref =
      kind === 'merge_request'
        ? `mr:${project ?? '?'}/${id ?? '?'}`
        : `${kind}:${project ?? '?'}/${id ?? '?'}`
    // Only an MR hook carries the updated_at that versions it; others are never "older".
    return {
      ref,
      seq: kind === 'merge_request' ? epoch(attrs.updated_at) : null,
      match: project ? { repo: project } : {},
    }
  }
  if (source === 'erpnext') {
    const name = str(b.name)
    return {
      ref: `ticket:${name ?? '?'}`,
      seq: epoch(b.modified),
      match: name ? { ticket: name } : {},
    }
  }
  if (source === 'jira') {
    const issue = (b.issue ?? {}) as Record<string, unknown>
    const key = str(issue.key)
    const updated =
      epoch((issue.fields as Record<string, unknown> | undefined)?.updated) ?? epoch(b.timestamp)
    return { ref: `ticket:${key ?? '?'}`, seq: updated, match: key ? { ticket: key } : {} }
  }
  const project = str((b.project as Record<string, unknown> | undefined)?.path_with_namespace)
  const slug = str((b.object_attributes as Record<string, unknown> | undefined)?.slug)
  return { ref: `kb:${project ?? '?'}/${slug ?? '?'}`, seq: null, match: {} }
}

function parseBody(raw: Buffer): { ok: true; body: Record<string, unknown> } | { ok: false } {
  try {
    const v = JSON.parse(raw.toString('utf8')) as unknown
    return v && typeof v === 'object' && !Array.isArray(v)
      ? { ok: true, body: v as Record<string, unknown> }
      : { ok: false }
  } catch {
    return { ok: false }
  }
}

export async function ingestWebhook(
  pool: Pool,
  verifier: WebhookVerifierLike,
  source: WebhookSource,
  headers: Record<string, string>,
  rawBody: Buffer,
): Promise<IngestResult> {
  const v = verifier.verify(source, headers, rawBody)
  if (!v.ok) return { status: 401, reason: `core/sweep:webhook-unverified (${v.reason})` }
  const parsed = parseBody(rawBody)
  if (!parsed.ok) return { status: 400, reason: 'body is not a JSON object' }
  const obj = objectOf(source, parsed.body)

  return withTransaction(pool, async (tx) => {
    if (obj.seq !== null) {
      const hw = await tx.query<{ max_seq: string }>(
        `select max_seq from webhook_hw where source = $1 and object_ref = $2 for update`,
        [source, obj.ref],
      )
      if (hw.rows[0] && Number(hw.rows[0].max_seq) >= obj.seq)
        return { status: 200 as const, reason: 'older-or-equal delivery' }
    }
    const ins = await tx.query<{ id: string }>(
      `insert into webhook_inbox (source, dedupe_key, object_ref, object_seq, payload)
       values ($1, $2, $3, $4, $5) on conflict (source, dedupe_key) do nothing returning id`,
      [source, v.dedupeKey, obj.ref, obj.seq, JSON.stringify(parsed.body)],
    )
    if (!ins.rows[0]) return { status: 200 as const, reason: 'duplicate' }
    if (obj.seq !== null) {
      await tx.query(
        `insert into webhook_hw (source, object_ref, max_seq) values ($1, $2, $3)
         on conflict (source, object_ref) do update set max_seq = greatest(webhook_hw.max_seq, excluded.max_seq)`,
        [source, obj.ref, obj.seq],
      )
    }
    if (obj.match.repo || obj.match.ticket) {
      await tx.query(
        `update sweep_slot s set wake = true
           from run r
          where s.run_id = r.id and r.state in ('active','held')
            and (r.repo = $1 or r.ticket_ref = $2)`,
        [obj.match.repo ?? null, obj.match.ticket ?? null],
      )
    }
    await notify(tx, 'sweep_wake', '')
    return { status: 202 as const, inboxId: Number(ins.rows[0].id) }
  })
}
