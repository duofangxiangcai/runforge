// What `pkd/effector/ledger-write` writes into Ledger `docs` (key repo, page, ticket; K-382): the
// PendingItem actions confirm / discard / redraft-requested (SAT's doc session consumes the last,
// A-10) and `review-rejected` (read by pkd/rule/reviewer-rejected). One entry per page of the
// doc-change when the Effect carries it, otherwise one entry for the whole ticket (page `*`).
import type { EffectRequest, JsonValue } from '../../../visit/ph/sdk'
import { actionRecord } from '../../lib/effect'
import { isObj, str } from '../../lib/plugin'
import type { DocChange } from './lib/doc'

const ENTRIES = new Set(['confirmed', 'discarded', 'redraft-requested', 'review-rejected'])

export function docsLedgerWrites(
  req: EffectRequest,
): Array<{ keyParts: Record<string, string>; payload: JsonValue }> {
  const entry = str(req.params, 'entry')
  if (!entry || !ENTRIES.has(entry))
    throw new Error(`docs Ledger: unknown entry "${entry ?? ''}" (${[...ENTRIES].join(' | ')})`)
  // review-rejected (onAccept): only when the conclusion carries reds of the review gate, with them as evidence.
  let rejected: JsonValue[] = []
  if (entry === 'review-rejected') {
    const gate = str(req.params, 'gate') ?? 'doc-review'
    rejected = (req.conclusion?.reds ?? [])
      .filter((r) => r.gateId === gate)
      .map((r) => ({ ref: r.finding.ref, title: r.finding.title }))
    if (rejected.length === 0) return []
  }
  const rec = actionRecord(req)
  const by = rec
    ? typeof rec.actor === 'string'
      ? rec.actor
      : isObj(rec.actor)
        ? (str(rec.actor, 'userId') ?? str(rec.actor, 'id'))
        : null
    : null
  const body = req.artifact?.body
  const pages =
    isObj(body ?? null) && Array.isArray((body as unknown as DocChange).pages)
      ? (body as unknown as DocChange).pages.map((p) => p.page)
      : []
  const payload = (page: string): JsonValue => ({
    entry,
    page,
    by,
    at: req.meta.now,
    ...(req.artifact ? { artifactHash: req.artifact.hash } : {}),
    ...(rejected.length > 0 ? { findings: rejected } : {}),
    ...(isObj(req.params) && typeof req.params.pendingItem === 'string'
      ? { pendingItem: req.params.pendingItem }
      : {}),
  })
  return (pages.length > 0 ? pages : ['*']).map((page) => ({
    keyParts: { page },
    payload: payload(page),
  }))
}
