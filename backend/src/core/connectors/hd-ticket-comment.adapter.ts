import { Injectable } from '@nestjs/common'
import type { TicketCommentPort } from '../../edges/ext/ports/ticket/ticket-comment.port'
import { clean } from '../../edges/ext/ports/ticket/clean-text'
import { RelayService } from '../../relay/relay.service'
import type { Identity } from '../governance/identity'

// The principal this adapter writes as. There is no human at the other end of a level-4
// escalation's delivery — the HARNESS composes and posts the comment, never the agent that raised
// it (routing.ts) — so, exactly like the unattended sweep (`SWEEP_IDENTITY` in
// workflow/triggers/sweep.service.ts), the write carries its own system identity rather than
// borrowing the identity of whoever happened to trigger the run. It needs an ERPNext credential in
// the connector credential store, or the deployment's global key (ERPNEXT_API_KEY), or every post
// here fails.
export const HARNESS_ESCALATION_IDENTITY: Identity = {
  username: 'harness-escalation-bot',
  role: 'system',
}

// `TicketCommentPort` over the real Frappe REST client (DESIGN suspension-lifecycle §escalation
// routing). Writes a `HD Ticket Comment` — the doctype a work order's own helpdesk ticket carries
// its comments as (see relay.service.ts's `postComment`, the proven shape this mirrors) — never the
// `DE-CN Collaboration` relay doctype `ErpNextRelayConnector`/`erpnext-relay-connector.ts` writes to.
//
// `targetSite` is accepted because it is part of `Destination`'s `to: 'ticket'` shape (routing.ts)
// and Task 4 forwards it verbatim; there is exactly one ERPNext deployment configured today
// (`ERPNEXT_BASE_URL`, resolved by `FrappeClientFactory`), so it does not yet select among several —
// a later task wires that up if Example ever runs more than one.
@Injectable()
export class HdTicketCommentAdapter implements TicketCommentPort {
  constructor(private readonly relay: RelayService) {}

  async post(input: { targetSite: string; ticketRef: string; comment: string }): Promise<void> {
    // Every source takes the comment through the relay, which routes by ticket id, owns the
    // source's credential and makes it the governed, audited write (`relay.thread.post`). The
    // escalation identity needs a credential provisioned for it in each source.
    await this.relay.postPlainComment(
      HARNESS_ESCALATION_IDENTITY,
      input.ticketRef,
      clean('comment', input.comment),
    )
  }
}
