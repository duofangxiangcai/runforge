// RelayService's ERPNext follow-up writes after a ticket or comment exists: file uploads onto it,
// the create-time assignment, and the roster history row. Each collects or logs its failure instead
// of throwing, because the document it hangs off is already real. A plain class the facade
// constructs, handing it the facade's logger and governed-write envelope; never a Nest provider.
import type { Logger } from '@nestjs/common'
import type { FrappeDoc } from '../core/connectors/frappe'
import type { GovernanceService } from '../core/governance/governance.service'
import type { Identity } from '../core/governance/identity'
import { errorMessage } from '../core/util/error-message'
import { assignmentAction } from './assignment-action'
import { HD_ACTIVITY, HD_COMMENT, HD_TICKET } from './erpnext-doctypes'
import type { FrappeClient } from './erpnext-ticket-reads'
import type {
  AttachmentUpload,
  CreateWithAttachmentsResult,
  PostThreadResult,
} from './relay-contract'

// RelayService.governWrite: the governance envelope plus the list-cache invalidation.
export type GovernWrite = <T>(
  req: Parameters<GovernanceService['govern']>[0],
  fn: () => Promise<T>,
) => Promise<T>

export class ErpnextTicketWrites {
  constructor(
    private readonly logger: Logger,
    private readonly governWrite: GovernWrite,
  ) {}

  // Upload each file onto the freshly created ticket, one governed write per file, so an attachment
  // leaves its own trail rather than hiding inside the create record. A failed upload is collected:
  // the ticket is already real, and throwing would lose the user's text.
  async attachToTicket(
    identity: Identity,
    client: FrappeClient,
    id: string,
    files: AttachmentUpload[],
  ): Promise<{
    attached: FrappeDoc[]
    failedAttachments: CreateWithAttachmentsResult['failedAttachments']
  }> {
    const attached: FrappeDoc[] = []
    const failedAttachments: CreateWithAttachmentsResult['failedAttachments'] = []
    for (const file of files) {
      try {
        const doc = await this.governWrite(
          { identity, action: 'relay.ticket.attach', write: true, target: id },
          () =>
            client.uploadFile({
              doctype: HD_TICKET,
              docname: id,
              fileName: file.fileName,
              content: file.content,
              contentType: file.contentType,
            }),
        )
        attached.push(doc)
      } catch (err) {
        const reason = errorMessage(err)
        this.logger.warn(`Attachment ${file.fileName} failed on ticket ${id}: ${reason}`)
        failedAttachments.push({ fileName: file.fileName, reason })
      }
    }
    return { attached, failedAttachments }
  }

  // Assign the freshly created ticket, in one call for everyone picked. Separate from the create for a
  // reason that is not ours to change: a ToDo points at a saved document, so there is no way to assign
  // during the insert — the same ordering that forces create-then-attach for files.
  //
  // Collected, never thrown: the ticket is already real by the time this can fail, and throwing would
  // discard the text the user wrote. Every person is named back to the caller instead.
  async assign(
    identity: Identity,
    client: FrappeClient,
    id: string,
    users: string[],
  ): Promise<CreateWithAttachmentsResult['failedAssignees']> {
    if (users.length === 0) return []
    try {
      await this.governWrite(
        { identity, action: 'relay.ticket.assign', write: true, target: id },
        async () => {
          await client.assignTo({ doctype: HD_TICKET, docname: id, users })
          // Inside the envelope, not after it: the history row is a second ERPNext write belonging to
          // this same action, and governance is the front door every write goes through. setAssignees
          // already has it inside for the same reason.
          await this.logAssignment(client, id, users, [])
        },
      )
      return []
    } catch (err) {
      const reason = errorMessage(err)
      this.logger.warn(`Assignment failed on ticket ${id}: ${reason}`)
      // assign_to.add is one call for the whole list, so a failure is all-or-nothing — every requested
      // person is reported rather than guessing which of them might have landed.
      return users.map((user) => ({ user, reason }))
    }
  }

  // Record a roster change in the ticket's history.
  //
  // Assigning leaves no trace of its own. `assign_to.add` writes a ToDo and stops there, and
  // HD Ticket Activity is only written by Helpdesk for status/priority/team/contact/type/SLA changes —
  // `_assign` is not among them. Helpdesk's own agent UI papers over that by inserting this row
  // client-side once the assignment call returns (desk/src/components/ticket-agent/AssignTo.vue), which
  // is why the trace shows up there. We write the same row, worded the same way, so a ticket assigned
  // from either UI reads alike in the feed.
  //
  // Never throws. By the time it runs the assignment has already landed, and a missing history line is
  // not worth reporting a successful assignment as failed — which is what raising here would do, since
  // both callers read a throw as "the roster did not apply".
  async logAssignment(
    client: FrappeClient,
    id: string,
    added: string[],
    dropped: string[],
  ): Promise<void> {
    const action = assignmentAction(added, dropped)
    if (action === '') return
    try {
      await client.createDoc(HD_ACTIVITY, { ticket: id, action })
    } catch (err) {
      const reason = errorMessage(err)
      this.logger.warn(`Assignment on ticket ${id} landed but was not recorded: ${reason}`)
    }
  }

  // Upload each file onto a comment, one governed write per file so the audit names what was attached
  // where. Sequential rather than concurrent: the same reason the ticket's uploads are — a burst of
  // multipart writes against one ERPNext site buys nothing and makes a partial failure harder to read.
  async attachToComment(
    identity: Identity,
    client: FrappeClient,
    commentName: string,
    files: AttachmentUpload[],
  ): Promise<PostThreadResult['failedAttachments']> {
    const failed: PostThreadResult['failedAttachments'] = []
    if (!commentName)
      return files.map((f) => ({ fileName: f.fileName, reason: 'comment not saved' }))
    for (const file of files) {
      try {
        await this.governWrite(
          { identity, action: 'relay.thread.attach', write: true, target: commentName },
          () =>
            client.uploadFile({
              doctype: HD_COMMENT,
              docname: commentName,
              fileName: file.fileName,
              content: file.content,
              contentType: file.contentType,
            }),
        )
      } catch (err) {
        const reason = errorMessage(err)
        this.logger.warn(`Attachment ${file.fileName} failed on comment ${commentName}: ${reason}`)
        failed.push({ fileName: file.fileName, reason })
      }
    }
    return failed
  }
}
