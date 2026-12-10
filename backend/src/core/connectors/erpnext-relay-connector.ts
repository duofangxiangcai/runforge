import { BadRequestException, ForbiddenException, Logger } from '@nestjs/common'
import {
  RELAY_DIRECTIONS,
  type RelayStatus,
  type RelayTicket,
  type TicketSource,
  type UpdateTicketPatch,
} from '../../relay/relay-contract'
import type { RelayService } from '../../relay/relay.service'
import { isAgentIdentity, type Identity } from '../governance/identity'
import { errorMessage } from '../util/error-message'
import type { ConnectorDescriptor } from '../registry/descriptor'
import type { CallContext, ToolDef, ToolResult } from '../registry/spi'
import { NativeConnector } from './native-connector'
import { ADVANCE_TARGETS, canAdvance, matchesFilter, type RelayFilter } from './relay-shape'

// The native ERPNext relay connector (DESIGN-0014-B), over HD Ticket. It owns no Frappe code: every
// call goes through `RelayService`, which resolves the CALLING USER's ERPNext credential, or the
// deployment's global key for a user without one (`FrappeClientFactory.forIdentity`), maps HD Ticket, refuses Chinese prose and runs each write through
// `GovernanceService.govern` under its registered relay verb. What this class adds is what the relay
// HTTP routes do not have: the forward-only status guard, the refusal of agent identities on
// `advance`/`update`, and a closed list of editable fields. There is no create and no delete.
export type RelayGateway = Pick<
  RelayService,
  'get' | 'list' | 'update' | 'setStatus' | 'postThread' | 'sources'
>

const TICKET_SOURCES: readonly TicketSource[] = ['erpnext', 'jira', 'internal']

// No `authRef`, no `restBase`: the credential is resolved per caller by the relay (their own, or the
// deployment's global key), never named on the descriptor, and the base URL is deployment
// configuration that `GET /api/gateway/extensions` should not publish.
export const ERPNEXT_RELAY_DESCRIPTOR: ConnectorDescriptor = {
  id: 'erpnext-relay',
  kind: 'connector',
  contractVersion: '1.0.0',
  displayName: 'ERPNext Helpdesk relay (HD Ticket)',
  location: 'local',
  status: 'enabled',
  capabilities: [
    'erpnext.relay.read',
    'erpnext.relay.search',
    'erpnext.relay.update',
    'erpnext.relay.advance',
    'erpnext.thread.post',
  ],
  tags: ['erpnext', 'relay', 'native'],
  mode: 'native',
  impl: 'ErpNextRelayConnector',
  writeScope: { enabled: true, allow: ['relay.update', 'relay.advance', 'thread.post'] },
}

// ponytail: a search scans the newest SCAN_LIMIT tickets and filters in memory; a filter that matches
// only older tickets finds nothing. Page the scan if agents need deeper history.
const SCAN_LIMIT = 200
const MAX_HITS = 50
const PATCH_KEYS = [
  'title',
  'description',
  'direction',
  'requirementRef',
  'ticketType',
  'repo',
] as const

export class ErpNextRelayConnector extends NativeConnector {
  private readonly logger = new Logger(ErpNextRelayConnector.name)

  constructor(
    desc: ConnectorDescriptor,
    private readonly relay: RelayGateway,
  ) {
    super(desc)
  }

  tools(): ToolDef[] {
    return [
      {
        name: 'erpnext.relay.read',
        kind: 'read',
        action: 'relay.read',
        title: 'Read an HD Ticket (full relay shape)',
      },
      {
        name: 'erpnext.relay.search',
        kind: 'read',
        action: 'relay.search',
        title:
          'List tickets of every configured source, or one (status/direction/type/owner/source)',
      },
      {
        name: 'erpnext.relay.update',
        kind: 'write',
        action: 'relay.update',
        title:
          "Edit an HD Ticket's own fields (title, description, direction, requirementRef, ticketType, repo)",
      },
      {
        name: 'erpnext.relay.advance',
        kind: 'write',
        action: 'relay.advance',
        title: 'Advance an HD Ticket one status step (or soft-cancel)',
      },
      {
        name: 'erpnext.thread.post',
        kind: 'write',
        action: 'thread.post',
        title: 'Comment on an HD Ticket',
      },
    ]
  }

  async invoke(
    tool: string,
    input: Record<string, unknown> | undefined,
    ctx: CallContext,
  ): Promise<ToolResult> {
    return { tool, outcome: 'ok', data: await this.dispatch(tool, input ?? {}, ctx) }
  }

  private dispatch(
    tool: string,
    input: Record<string, unknown>,
    ctx: CallContext,
  ): Promise<unknown> {
    switch (tool) {
      case 'erpnext.relay.read':
        return this.read(input, ctx)
      case 'erpnext.relay.search':
        return this.search(input, ctx)
      case 'erpnext.relay.update':
        return this.update(input, ctx)
      case 'erpnext.relay.advance':
        return this.advance(input, ctx)
      case 'erpnext.thread.post':
        return this.post(input, ctx)
      default:
        return Promise.reject(new Error(`Tool not exposed by connector ${this.desc.id}: ${tool}`))
    }
  }

  private async read(input: Record<string, unknown>, ctx: CallContext) {
    return this.relay.get(ctx.identity, ticketId(input))
  }

  private async search(input: Record<string, unknown>, ctx: CallContext) {
    const filter: RelayFilter = {
      status: optional(input, 'status'),
      direction: optional(input, 'direction'),
      type: optional(input, 'type'),
      owner: optional(input, 'owner'),
    }
    const named = optional(input, 'source')
    if (named !== undefined && !(TICKET_SOURCES as readonly string[]).includes(named)) {
      throw new BadRequestException(`source must be one of ${TICKET_SOURCES.join(', ')}`)
    }
    // The named source, else every configured one (ERPNext when none is, keeping its own error).
    const configured = this.relay.sources()
    const fallback = configured.length > 0 ? configured : ['erpnext' as const]
    const sources = named ? [named as TicketSource] : fallback
    const open = input.open === true
    const reads = await Promise.allSettled(
      sources.map((source) => this.relay.list(ctx.identity, { limit: SCAN_LIMIT, open, source })),
    )
    // A failing source is left out and logged, as the sweep's status read does; only a total failure
    // rejects.
    const failed = reads.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
    if (failed.length === reads.length) throw failed[0].reason
    const rows: RelayTicket[] = reads.flatMap((r, i) => {
      if (r.status === 'fulfilled') return r.value
      this.logger.warn(
        `Ticket search read from ${sources[i]} failed, its tickets sit out: ${errorMessage(r.reason)}`,
      )
      return []
    })
    // By `modifiedUtc`: `modified` is site-local on ERPNext and UTC elsewhere.
    if (sources.length > 1) rows.sort((a, b) => b.modifiedUtc.localeCompare(a.modifiedUtc))
    return rows.filter((row) => matchesFilter(row, filter)).slice(0, MAX_HITS)
  }

  private async update(input: Record<string, unknown>, ctx: CallContext) {
    refuseAgent(ctx.identity, 'edit ticket fields')
    const id = ticketId(input)
    const patch: Record<string, string> = {}
    for (const key of PATCH_KEYS) {
      const value = input[key]
      if (typeof value === 'string') patch[key] = value
    }
    if (Object.keys(patch).length === 0) {
      throw new BadRequestException(
        `Nothing to update: send at least one of ${PATCH_KEYS.join(', ')}`,
      )
    }
    if (
      patch.direction !== undefined &&
      !(RELAY_DIRECTIONS as readonly string[]).includes(patch.direction)
    ) {
      throw new BadRequestException(`direction must be one of ${RELAY_DIRECTIONS.join(', ')}`)
    }
    return this.relay.update(ctx.identity, { id, patch: patch as UpdateTicketPatch })
  }

  // ponytail: read-then-write, so a concurrent status change between the two is not seen; ERPNext
  // still validates the status name. Add a `modified` precondition if two writers become common.
  private async advance(input: Record<string, unknown>, ctx: CallContext) {
    refuseAgent(ctx.identity, 'advance ticket status')
    const id = ticketId(input)
    // Checked BEFORE the ticket is read, and apart from `canAdvance`: an unknown target would reach
    // the lifecycle check and read as an illegal transition (a fact about the ticket) when it is a
    // malformed call. `Open` is a real status that nothing moves back to, so it stays a transition.
    const to = required(input, 'to') as RelayStatus
    if (to !== 'Open' && !ADVANCE_TARGETS.includes(to)) {
      throw new BadRequestException(
        `Unknown relay status: ${to} — expected one of ${ADVANCE_TARGETS.join(', ')}`,
      )
    }
    const current = await this.relay.get(ctx.identity, id)
    if (!canAdvance(current.status, to)) {
      throw new BadRequestException(
        `Illegal relay transition for ${id}: ${current.status} -> ${to}`,
      )
    }
    return this.relay.setStatus(ctx.identity, { id, status: to })
  }

  private async post(input: Record<string, unknown>, ctx: CallContext) {
    const id = ticketId(input)
    const text = required(input, 'text')
    const byAgent = isAgentIdentity(ctx.identity)
    // The author is the authenticated caller, never `input.by`. An agent comment says so in the text,
    // because an HD Ticket Comment has no field for it.
    const result = await this.relay.postThread(ctx.identity, {
      id,
      side: ctx.identity.side ?? 'DE',
      author: ctx.identity.username,
      source: byAgent ? 'agent' : 'user',
      lang: 'en',
      text: byAgent ? `[agent run ${ctx.runId ?? 'unknown'}] ${text}` : text,
    })
    return result.ticket
  }
}

function refuseAgent(identity: Identity, what: string): void {
  if (isAgentIdentity(identity)) throw new ForbiddenException(`An agent identity may not ${what}`)
}

function required(input: Record<string, unknown>, key: string): string {
  const value = input[key]
  if (typeof value !== 'string' || !value.trim()) {
    throw new BadRequestException(`"${key}" is required`)
  }
  return value.trim()
}

// HD Ticket names are short ids. Refusing anything else keeps a path, a filter expression or a
// default out of the Frappe URL (there is deliberately no `REL-1001` fallback any more).
function ticketId(input: Record<string, unknown>): string {
  const id = required(input, 'id')
  if (!/^[\w-]{1,64}$/.test(id)) throw new BadRequestException('"id" is not a valid ticket id')
  return id
}

const optional = <T extends string>(input: Record<string, unknown>, key: string): T | undefined =>
  typeof input[key] === 'string' ? (input[key] as T) : undefined
