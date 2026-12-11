// Finding and describing the Run's MR for the S4 plugins. Pure helpers plus one port walk.
import type { EffectRequest, JsonValue, SourceRequest } from '../../../../visit/ph/sdk'
import { runContext } from '../../../lib/effect'
import { isObj, str, type PortRead } from '../../../lib/plugin'
import { ctxOf, type MrFactsView, type MrReadPort, type MrRef } from '../../s3/lib/ports'

/**
 * The open MR of this Run: `params.sourceBranch` when the station names it, else the newest open MR
 * whose source branch or title carries the ticket key (PI-8: one MR per Run and target branch).
 */
export async function findRunMr(
  port: MrReadPort,
  req: SourceRequest,
): Promise<PortRead<MrFactsView>> {
  const branch = str(req.params, 'sourceBranch')
  const list = await port.listMrs(
    req.run.repo,
    { state: 'opened', ...(branch ? { sourceBranch: branch } : {}) },
    ctxOf(req),
  )
  if (list.kind !== 'content') return list
  const key = req.run.ticket.key.toLowerCase()
  const mine = list.value
    .filter(
      (mr) =>
        branch ||
        mr.sourceBranch.toLowerCase().includes(key) ||
        mr.title.toLowerCase().includes(key),
    )
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))
  return mine[0]
    ? { kind: 'content', value: mine[0] }
    : { kind: 'absent', why: `no open MR for ${req.run.ticket.key}` }
}

/** The MR an Effect acts on: its `from` Artifact (pkd.mr@1), else `params.mr`; project defaults to the Run's repo. */
export function mrOfEffect(req: EffectRequest): (MrRef & { headSha: string | null }) | null {
  const body = (req.artifact?.body ?? (isObj(req.params) ? req.params.mr : null)) as JsonValue
  if (!isObj(body) || typeof body.iid !== 'number') return null
  const project = typeof body.project === 'string' ? body.project : runContext(req)?.repo
  if (!project) return null
  return { project, iid: body.iid, headSha: typeof body.headSha === 'string' ? body.headSha : null }
}
