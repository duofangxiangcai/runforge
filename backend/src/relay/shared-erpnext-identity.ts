import { BadRequestException } from '@nestjs/common'
import type { FrappeDoc } from '../core/connectors/frappe'
import type { HttpFrappeRestClient } from '../core/connectors/http-frappe-rest-client'
import type { Identity } from '../core/governance/identity'

// Who a person is in ERPNext, and what that means for the writes made in their name, when the client
// may be on the deployment's global key (`sharedCredential`). Under that key every person reaches
// ERPNext as the same service account, so the key's own `get_logged_user` names nobody in
// particular: the person's SSO email (`Identity.email`, see identity.ts) stands in for it.

// The `code` of the refusal for a person whose ERPNext identity cannot be told: on the shared key
// and without an email. A page shows "unknown" for it; an access check refuses.
export const ERPNEXT_IDENTITY_UNKNOWN_CODE = 'erpnext-identity-unknown'

// What every person on the shared key is cached under: they all read the same data.
const SHARED_PRINCIPAL = '\u0000erpnext-shared-key'

type Client = Pick<HttpFrappeRestClient, 'whoAmI'> & { readonly sharedCredential?: boolean }

// The person's ERPNext identity (an email). On a personal credential, whoever that credential is;
// on the shared key, the SSO email, and a refusal without one. Never the service account: the
// debug terminal and the attempt claim compare this with a ticket's creator, and the service account
// is the creator of every ticket raised on the shared key.
export async function erpnextIdentityOf(client: Client, identity: Identity): Promise<string> {
  if (!client.sharedCredential) return client.whoAmI()
  const email = identity.email?.trim()
  if (email) return email
  throw new BadRequestException({
    statusCode: 400,
    message: 'No ERPNext identity: the ERPNext key is shared and this account has no email',
    error: 'Bad Request',
    code: ERPNEXT_IDENTITY_UNKNOWN_CODE,
  })
}

// The fields that name the person as a new ticket's raiser. Only needed on the shared key, where
// ERPNext would otherwise record the service account; empty when the person has no email.
export function raisedBy(client: Client, identity: Identity): FrappeDoc {
  const email = identity.email?.trim()
  return client.sharedCredential && email ? { raised_by: email } : {}
}

// A comment's text with the person named in front, on the shared key only: ERPNext shows the
// service account as its author. Not for the sweep's unattended comments, whose ticket claims are
// read back by their leading marker.
export function attributed(client: Client, identity: Identity, text: string): string {
  if (!client.sharedCredential) return text
  return `[${identity.email?.trim() || identity.username} via Workbench] ${text}`
}

// The key a cached read is kept under: per person on a personal credential, one for everybody on the
// shared key.
export function principalOf(client: Client, identity: Identity): string {
  return client.sharedCredential ? SHARED_PRINCIPAL : identity.username
}
