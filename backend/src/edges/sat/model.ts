import type { ModelGateway } from '../../runtime/mgw/mgw.types'
import type { SatService } from './sat.types'

// Every SAT model call goes through MGW with `purpose` = the service name and no Run attribution
// (SAT inv 8): MGW admits the purpose and charges the account/day ceiling. The author text is
// marked untrusted so MGW's filters and the prompt treat it as data.
export type SatModelResult =
  | { ok: true; text: string; usageLogId: string }
  | { ok: false; refusal: string; usageLogId: string | null }

export async function satModel(
  gw: Pick<ModelGateway, 'call'> | null,
  service: SatService,
  req: {
    system: string
    user: string
    maxOutputTokens: number
    ticketId?: string
    agentId?: string
    agentVersion?: string
  },
): Promise<SatModelResult> {
  if (!gw) return { ok: false, refusal: 'purpose-not-admitted', usageLogId: null }
  const r = await gw.call(
    {
      attribution: {
        agentId: req.agentId ?? `sat:${service}`,
        agentVersion: req.agentVersion ?? '1',
        ...(req.ticketId ? { ticketId: req.ticketId } : {}),
      },
    },
    {
      purpose: service,
      messages: [
        { role: 'system', content: req.system },
        { role: 'user', content: req.user, untrusted: true },
      ],
      maxOutputTokens: req.maxOutputTokens,
    },
  )
  return r.ok
    ? { ok: true, text: r.text, usageLogId: r.usageLogId }
    : { ok: false, refusal: r.refusal, usageLogId: r.usageLogId || null }
}
