// S6 `pkd/effector/wiki-write` (PKD §6.7; old core/docs/station6/write-step). Writes every page of the
// accepted doc-change through WikiPort with the page's base as `expect` (a stale base comes back as
// expectMismatch: re-read and rewrite, E3) and the one-time authorisation EXT.drain mints per
// execution (`params.authorizationId`, K-380). Which drafts may be written at all — confirmation,
// red checks, a rejected review, the rounds Limit — is decided before the Effect by its `rule`
// (has-doc-change, reviewer-rejected, needs-human-confirmation / action-is-confirm) and ENG (fix-4);
// the Effector refuses what it can see itself (no authorisation, a refused patch). A removed page goes
// through WikiPort.deletePage, with the same expect.
import type {
  ConfirmResult,
  EffectorManifest,
  EffectorPlugin,
  EffectRequest,
  EffectResult,
} from '../../../visit/ph/sdk'
import { writeCtx } from '../../lib/effect'
import { isObj, manifestOf, str } from '../../lib/plugin'
import type { PortRead } from '../../lib/plugin'
import type { WriteCtx, WriteOutcomeView } from '../shared/ports'
import { parsePage, type DocChange } from './lib/doc'

export interface WikiWritePort {
  write(
    page: string,
    patch: string,
    w: WriteCtx & { expect: string; authorizationId: string },
  ): Promise<WriteOutcomeView<{ revision: string }>>
  deletePage?(
    page: string,
    w: WriteCtx & { expect: string; authorizationId: string },
  ): Promise<WriteOutcomeView<{ revision: string }>>
  confirm(
    op: { kind: 'write'; page: string; content: string } | { kind: 'delete'; page: string },
    w: WriteCtx,
  ): Promise<PortRead<{ applied: boolean; value?: unknown }>>
}

const NO_AUTH = new Set([
  'core/external:credential-rejected',
  'core/external:scope-rejected',
  'core/plugin-host:port-unconfigured',
])

function changeOf(req: EffectRequest): DocChange | null {
  const b = req.artifact?.body
  return isObj(b ?? null) && Array.isArray((b as unknown as DocChange).pages)
    ? (b as unknown as DocChange)
    : null
}

const wikisOf = (c: DocChange): string[] => [
  ...new Set(c.pages.map((p) => parsePage(p.page)?.wiki ?? '').filter(Boolean)),
]

export const WIKI_WRITE: EffectorPlugin = {
  manifest: manifestOf<EffectorManifest>('pkd/effector/wiki-write'),
  async apply(req, ports): Promise<EffectResult> {
    const change = changeOf(req)
    if (!change)
      return {
        kind: 'failed',
        reason: 'check-red',
        detail: { message: 'no doc-change Artifact to write' },
      }
    if (change.nothingToWrite || change.pages.length === 0)
      return { kind: 'done', externalRef: 'wiki:nothing-to-write' }
    const authorizationId = str(req.params, 'authorizationId')
    if (!authorizationId)
      return {
        kind: 'failed',
        reason: 'no-authorization',
        detail: { message: 'no one-time wiki authorisation on the request (K-380)' },
      }
    const port = ports['wiki.write'] as WikiWritePort
    const removed = change.pages.filter((p) => p.kind === 'removed')
    if (removed.length > 0 && !port.deletePage) {
      // A removal is never faked as an empty page.
      return {
        kind: 'failed',
        reason: 'patch-refused',
        detail: { message: `the wiki port cannot remove ${removed.map((p) => p.page).join(', ')}` },
      }
    }
    const base = writeCtx(req, wikisOf(change))
    const refs: string[] = []
    for (const p of change.pages) {
      // The authorisation belongs to this execution's idempotency key; the port consumes it once per page.
      const w = { ...base, expect: p.base ?? '', authorizationId }
      const o =
        p.kind === 'removed'
          ? await port.deletePage!(p.page, w)
          : await port.write(p.page, p.content, w)
      if (o.kind === 'applied') {
        refs.push(`${p.page}@${o.value?.revision ?? ''}`)
        continue
      }
      if (o.kind === 'version-mismatch')
        return { kind: 'expectMismatch', observed: `${p.page}@${o.current ?? ''}` }
      if (o.kind === 'refused')
        return {
          kind: 'failed',
          reason: 'patch-refused',
          detail: { message: o.verbatim ?? 'the wiki refused the page', raw: p.page },
        }
      if (o.kind === 'unknown')
        return {
          kind: 'unknown',
          detail: {
            message: `${p.page}: ${o.evidence?.error ?? o.evidence?.message ?? 'outcome unknown'}`,
          },
        }
      const message = `${p.page}: ${o.evidence?.error ?? o.evidence?.message ?? o.reason ?? 'write failed'}`
      if (o.reason && NO_AUTH.has(o.reason))
        return { kind: 'failed', reason: 'no-authorization', detail: { message, raw: o.reason } }
      return { kind: 'failed', reason: 'transient', detail: { message, raw: o.reason ?? '' } }
    }
    return { kind: 'done', externalRef: `wiki:${refs.join(',')}` }
  },
  async confirm(req, ports): Promise<ConfirmResult> {
    const change = changeOf(req)
    if (!change) return { kind: 'unreadable', detail: { message: 'no doc-change Artifact' } }
    const port = ports['wiki.write'] as WikiWritePort
    const w = writeCtx(req, wikisOf(change))
    for (const p of change.pages) {
      const r = await port.confirm(
        p.kind === 'removed'
          ? { kind: 'delete', page: p.page }
          : { kind: 'write', page: p.page, content: p.content },
        w,
      )
      if (r.kind === 'failed')
        return { kind: 'unreadable', detail: { message: r.evidence?.message ?? r.reason } }
      if (r.kind === 'absent' || !r.value.applied) return { kind: 'notApplied' }
    }
    return { kind: 'applied', externalRef: `wiki:${change.pages.map((p) => p.page).join(',')}` }
  },
}
