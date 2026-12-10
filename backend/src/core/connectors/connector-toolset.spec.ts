import { ForbiddenException } from '@nestjs/common'
import { ToolGatewayService } from '../../gateway/tool-gateway.service'
import { AuditStore } from '../audit/audit.store'
import { GovernanceService } from '../governance/governance.service'
import type { Identity } from '../governance/identity'
import { SecretStore } from '../secrets/secret-store'
import { ConnectorRuntime } from './connector-runtime'
import { connectorToolset } from './connector-toolset'
import {
  ERPNEXT_RELAY_DESCRIPTOR,
  ErpNextRelayConnector,
  type RelayGateway,
} from './erpnext-relay-connector'

const wang: Identity = { username: 'wang', role: 'CN Developer', side: 'CN' }
const ticket = {
  id: '7',
  status: 'Open',
  assignees: [],
  ticketType: 'Bug',
  direction: 'DE→CN',
}

describe('connector axis through the gateway envelope (HD Ticket)', () => {
  const build = () => {
    const relay = {
      get: jest.fn(async () => ticket),
      list: jest.fn(async () => []),
      update: jest.fn(async () => ticket),
      setStatus: jest.fn(async (_i: unknown, x: { status: string }) => ({
        ...ticket,
        status: x.status,
      })),
      postThread: jest.fn(async () => ({ ticket, failedAttachments: [] })),
    }
    const audit = new AuditStore()
    const connector = new ConnectorRuntime(
      new ErpNextRelayConnector(ERPNEXT_RELAY_DESCRIPTOR, relay as unknown as RelayGateway),
      {
        ttlMs: 1000,
        resilience: {
          timeoutMs: 1000,
          maxRetries: 1,
          baseDelayMs: 1,
          failureThreshold: 3,
          resetMs: 100,
        },
      },
    )
    const gateway = new ToolGatewayService(
      new GovernanceService(audit),
      audit,
      new SecretStore(),
      connectorToolset(connector, 'erpnext'),
    )
    gateway.onModuleInit()
    return { relay, audit, gateway }
  }

  it('carries no shared backend credential on any tool', () => {
    expect(
      connectorToolset(
        new ErpNextRelayConnector(ERPNEXT_RELAY_DESCRIPTOR, {} as RelayGateway),
        'erpnext',
      ).every((x) => x.authRef === undefined),
    ).toBe(true)
  })

  it('audits a write at the door with the run attribution and reaches the relay as the caller', async () => {
    const { relay, audit, gateway } = build()
    await gateway.invoke({
      identity: wang,
      tool: 'erpnext.relay.advance',
      input: { id: '7', to: 'Accepted' },
      runId: 'run-1',
      attribution: { agent: 'review-agent-v1' } as never,
    })
    expect(relay.setStatus).toHaveBeenCalledWith(wang, { id: '7', status: 'Accepted' })
    const row = audit.list({ runId: 'run-1' }).find((e) => e.action === 'relay.advance')
    expect(row).toMatchObject({ actor: 'wang', outcome: 'ok' })
  })

  it('records a refused agent advance as an error and never writes', async () => {
    const { relay, audit, gateway } = build()
    await expect(
      gateway.invoke({
        identity: { ...wang, via: 'agent' },
        tool: 'erpnext.relay.advance',
        input: { id: '7', to: 'Accepted' },
        runId: 'run-2',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException)
    expect(relay.setStatus).not.toHaveBeenCalled()
    expect(audit.list({ runId: 'run-2' }).some((e) => e.outcome === 'error')).toBe(true)
  })

  it('serves the second identical read from cache but not to another user', async () => {
    const { relay, gateway } = build()
    await gateway.invoke({ identity: wang, tool: 'erpnext.relay.read', input: { id: '7' } })
    await gateway.invoke({ identity: wang, tool: 'erpnext.relay.read', input: { id: '7' } })
    await gateway.invoke({
      identity: { username: 'mueller', role: 'DE Developer' },
      tool: 'erpnext.relay.read',
      input: { id: '7' },
    })
    expect(relay.get).toHaveBeenCalledTimes(2)
  })
})
