import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import { GovernanceService } from '../core/governance/governance.service'
import type { Identity } from '../core/governance/identity'
import {
  ConnectorAccess,
  isCredentialConnectorId,
  type ConnectorAccessStatus,
  type CredentialConnectorId,
} from './connector-access.service'
import { ConnectorCredentialStore } from './connector-credential'
import { OAuthFlowStore } from './oauth/oauth-flow-store'

// A token pasted on the Settings page: the fields of a `manual` ConnectorSecret.
export interface ManualCredentialInput {
  apiKey: string
  apiSecret: string
}

// Per-connector required fields of a manual token. ERPNext needs the (apiKey, apiSecret) token pair,
// Jira the (account email, API token) pair; GitLab is a single PAT held in apiKey (apiSecret unused).
// A connector absent here has no resolve path. OAuth grants are not entered here and are not checked
// against this.
const REQUIRED: Record<CredentialConnectorId, (keyof ManualCredentialInput)[]> = {
  erpnext: ['apiKey', 'apiSecret'],
  jira: ['apiKey', 'apiSecret'],
  gitlab: ['apiKey'],
}

// `isCredentialConnectorId` matches a fixed list and `Object.hasOwn` the table, never `connectorId in
// REQUIRED`: a plain object literal answers a bracket lookup for `constructor`, `toString`,
// `__proto__` or `hasOwnProperty` with the inherited member, and `connectorId` is client-supplied.
function assertSupported(connectorId: string): asserts connectorId is CredentialConnectorId {
  if (!isCredentialConnectorId(connectorId) || !Object.hasOwn(REQUIRED, connectorId))
    throw new NotFoundException(`Unknown connector: ${connectorId}`)
}

// The governance spine for per-user connector credentials. Owner is always the authenticated
// principal (never client-supplied). store/revoke are audited; store is on the bounded-write
// allow-list. Responses carry only non-secret status (ConnectorAccessStatus) — no token, key or
// secret ever round-trips out.
@Injectable()
export class ConnectorCredentialService {
  constructor(
    private readonly repo: ConnectorCredentialStore,
    private readonly gov: GovernanceService,
    private readonly access: ConnectorAccess,
    private readonly flows: OAuthFlowStore,
  ) {}

  async store(
    identity: Identity,
    connectorId: string,
    secret: ManualCredentialInput,
    now: string,
  ): Promise<ConnectorAccessStatus> {
    assertSupported(connectorId)
    for (const field of REQUIRED[connectorId]) {
      if (!secret[field]?.trim()) {
        throw new BadRequestException(`${field} is required for ${connectorId}`)
      }
    }
    const origin = this.access.currentOrigin(connectorId)
    return this.gov.govern(
      { identity, action: 'connector.credential.store', write: true, target: connectorId },
      async () => {
        await this.repo.provide(
          identity.username,
          connectorId,
          {
            kind: 'manual',
            apiKey: secret.apiKey.trim(),
            apiSecret: secret.apiSecret.trim(),
            ...(origin ? { origin } : {}),
          },
          now,
        )
        return { configured: true, kind: 'manual', updatedAt: now }
      },
    )
  }

  status(identity: Identity, connectorId: string): Promise<ConnectorAccessStatus> {
    assertSupported(connectorId)
    return this.gov.govern(
      { identity, action: 'connector.credential.status', target: connectorId },
      () => this.access.status(identity.username, connectorId),
    )
  }

  // Clearing your own stored credential — audited, owner-scoped store is the guard, so (like
  // terminal.profile.delete) it is not on the bounded-write allow-list. For an OAuth grant this is
  // Disconnect: the grant is revoked at the system first (best effort), audited as its own action,
  // and the automatic post-login chain stops offering the connector until the person presses Connect.
  // Which of the two it is, is read through the envelope too, so a failing store is audited. The
  // Disconnect mark is written before the row is deleted: should the mark fail, the grant is still
  // there and a retry is a Disconnect again, not a Clear that never marks.
  async revoke(identity: Identity, connectorId: string): Promise<ConnectorAccessStatus> {
    assertSupported(connectorId)
    const connector = connectorId
    const { kind } = await this.status(identity, connector)
    return this.gov.govern(
      {
        identity,
        action: kind === 'oauth' ? 'connector.oauth.disconnect' : 'connector.credential.revoke',
        target: connectorId,
      },
      async () => {
        // Only an OAuth connector (not Jira) can hold a grant, so `kind` is never 'oauth' for Jira.
        if (kind === 'oauth' && connector !== 'jira')
          await this.flows.markDisconnected(identity.username, connector)
        await this.access.disconnect(identity.username, connector)
        return { configured: false }
      },
    )
  }
}
