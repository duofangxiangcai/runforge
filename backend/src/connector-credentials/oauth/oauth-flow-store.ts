import { randomUUID, timingSafeEqual } from 'node:crypto'
import { Injectable, Optional } from '@nestjs/common'
import type { Identity } from '../../core/governance/identity'
import type { ConnectorId } from '../connector-access.service'
import { InMemoryOAuthStateStore, OAuthStateStore, type Outcome } from './oauth-state.store'

export type { Outcome }
export type { OutcomeReason } from './oauth-state.store'

// One authorize round trip in flight. Held server-side only; the browser carries nothing but the
// flow id in an httpOnly cookie, so the verifier never leaves the server.
export interface OAuthFlow {
  identity: Identity
  connector: ConnectorId
  state: string
  codeVerifier: string
  returnTo: string
  // The connectors still to walk after this one; empty for a single Connect.
  remaining: ConnectorId[]
}

// Same lifetime and cap as the OIDC flows (oidc.service.ts): flows are minted by authenticated
// requests but redeemed by an unauthenticated callback, so each lives at most ten minutes. A person
// holds at most one pending flow per connector, so nobody can push anyone else's flows out of it.
const FLOW_TTL_MS = 10 * 60 * 1000
const MAX_FLOWS = 10_000
const COOLDOWN_MS = 12 * 60 * 60 * 1000

// Constant-time, so neither the state nor the flow id can be found one character at a time.
function sameSecret(received: string, expected: string): boolean {
  const a = Buffer.from(received)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

interface Entry {
  id: string
  flow: OAuthFlow
  expiresAt: number
}

// State of the connect chain. Pending flows stay in memory (ten minutes, single use: a restart
// mid-flow only ends in a redirect to `/`). Disconnects and outcomes, which the automatic chain's
// decisions rest on, go to the OAuthStateStore and survive a restart.
@Injectable()
export class OAuthFlowStore {
  // Keyed by the flow's `state`, the value the system hands back on the callback.
  private readonly flows = new Map<string, Entry>()
  // `owner::connector` -> the state of that person's pending flow for the connector.
  private readonly pending = new Map<string, string>()

  constructor(
    @Optional() private readonly state: OAuthStateStore = new InMemoryOAuthStateStore(),
  ) {}

  // Replaces the person's pending flow for the same connector: the newer tab wins.
  put(flow: OAuthFlow): string {
    const now = Date.now()
    const key = `${flow.identity.username}::${flow.connector}`
    const previous = this.pending.get(key)
    if (previous !== undefined) this.flows.delete(previous)
    // Insertion order is expiry order (one TTL for all), so expired and over-cap entries are at the front.
    for (const [state, entry] of this.flows) {
      if (entry.expiresAt >= now && this.flows.size < MAX_FLOWS) break
      this.drop(state, entry)
    }
    const id = randomUUID()
    this.flows.set(flow.state, { id, flow, expiresAt: now + FLOW_TTL_MS })
    this.pending.set(key, flow.state)
    return id
  }

  // Single use: the flow the callback's `state` names, only when the browser's cookie names that
  // same flow. Anything else takes nothing, so a stray callback cannot spend another tab's flow.
  take(state: string | undefined, id: string | undefined): OAuthFlow | undefined {
    const entry = state === undefined ? undefined : this.flows.get(state)
    if (!entry || !id || !sameSecret(id, entry.id) || !sameSecret(state!, entry.flow.state)) {
      return undefined
    }
    this.drop(state!, entry)
    return entry.expiresAt >= Date.now() ? entry.flow : undefined
  }

  // The live flow the browser's cookie names, without taking it.
  held(id: string | undefined): OAuthFlow | undefined {
    if (!id) return undefined
    const now = Date.now()
    for (const entry of this.flows.values()) {
      if (entry.id === id && entry.expiresAt >= now) return entry.flow
    }
    return undefined
  }

  record(owner: string, connector: ConnectorId, outcome: Omit<Outcome, 'at'>): Promise<void> {
    return this.state.recordOutcome(owner, connector, { at: new Date().toISOString(), ...outcome })
  }

  async outcome(owner: string, connector: ConnectorId): Promise<Outcome | undefined> {
    return (await this.state.get(owner, connector)).outcome
  }

  markDisconnected(owner: string, connector: ConnectorId): Promise<void> {
    return this.state.setDisconnected(owner, connector, new Date().toISOString())
  }

  clearDisconnected(owner: string, connector: ConnectorId): Promise<void> {
    return this.state.setDisconnected(owner, connector, null)
  }

  clientRejection(connector: ConnectorId): Promise<string | null> {
    return this.state.clientRejection(connector)
  }

  setClientRejection(connector: ConnectorId, fingerprint: string | null): Promise<void> {
    return this.state.setClientRejection(connector, fingerprint)
  }

  async isDisconnected(owner: string, connector: ConnectorId): Promise<boolean> {
    return (await this.state.get(owner, connector)).disconnected
  }

  // Why the automatic chain does not offer the connector now, from one read: the person
  // disconnected it, or it was skipped or left unfinished less than 12 h ago (retrying sooner is
  // the Connect button's job).
  async blocked(
    owner: string,
    connector: ConnectorId,
  ): Promise<'disconnected' | 'in-cooldown' | null> {
    const { disconnected, outcome } = await this.state.get(owner, connector)
    if (disconnected) return 'disconnected'
    const cooling =
      outcome?.result === 'skipped' && Date.now() - Date.parse(outcome.at) < COOLDOWN_MS
    return cooling ? 'in-cooldown' : null
  }

  private drop(state: string, entry: Entry): void {
    this.flows.delete(state)
    const key = `${entry.flow.identity.username}::${entry.flow.connector}`
    if (this.pending.get(key) === state) this.pending.delete(key)
  }
}
