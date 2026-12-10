export interface ConnectorCredentialStatus {
  configured: boolean
  kind?: 'manual' | 'oauth'
  accountEmail?: string
  needsReconnect?: boolean
  reconnectReason?: 'refused' | 'client-unset' | 'host-changed'
  updatedAt?: string
}

export type OutcomeReason =
  | 'unreachable'
  | 'denied'
  | 'exchange-failed'
  | 'state-mismatch'
  | 'identity-mismatch'
  | 'interrupted'
  | 'no-refresh-token'
  | 'identity-lookup-failed'
  | 'storage-unavailable'

// The last automatic or manual connect attempt for one system (backend oauth-flow-store.ts).
export interface Outcome {
  at: string
  result: 'connected' | 'skipped'
  reason?: OutcomeReason
  otherAccount?: string
}

export type ConnectorOutcomes = Partial<Record<'gitlab' | 'erpnext', Outcome>>

// Why the chain has no URL for a system (backend ChainStep.reason).
export type ChainReason =
  'not-configured' | 'unreachable' | 'in-cooldown' | 'storage-unavailable' | 'client-rejected'

export interface ChainStep {
  url: string | null
  reason?: ChainReason
}

export interface ConnectorCredentialInput {
  apiKey: string
  apiSecret: string
}

// Every method rejects with an `ApiError` (`@/api`) on a transport or HTTP failure; its `kind` tells a
// missing session (`auth`) from an unreachable server (`network`) and a refusal (`http`).
export interface ConnectorCredentialService {
  getStatus(connectorId: string): Promise<ConnectorCredentialStatus>
  // `input` is the plaintext secret: never log it or keep it client-side.
  store(connectorId: string, input: ConnectorCredentialInput): Promise<ConnectorCredentialStatus>
  clear(connectorId: string): Promise<ConnectorCredentialStatus>
  // Next authorization URL of the OAuth chain, or null when nothing is left to authorize.
  chain(returnTo: string, only?: string): Promise<ChainStep>
  outcomes(): Promise<ConnectorOutcomes>
}
