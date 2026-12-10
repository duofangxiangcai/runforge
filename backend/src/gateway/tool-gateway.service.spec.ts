import { BadRequestException, NotFoundException } from '@nestjs/common'
import { AuditStore } from '../core/audit/audit.store'
import { GovernanceService } from '../core/governance/governance.service'
import { SecretStore } from '../core/secrets/secret-store'
import { mockToolset } from './mock-toolset'
import { ToolGatewayService } from './tool-gateway.service'
import type { Identity } from '../core/governance/identity'
import type { GatewayTool } from './tool'

describe('ToolGatewayService', () => {
  let audit: AuditStore
  let gov: GovernanceService
  let secrets: SecretStore
  let gateway: ToolGatewayService
  const wang: Identity = { username: 'wang', role: 'CN Developer', side: 'CN' }

  const build = (toolset: GatewayTool[]): ToolGatewayService => {
    const svc = new ToolGatewayService(gov, audit, secrets, toolset)
    svc.onModuleInit()
    return svc
  }

  beforeEach(() => {
    audit = new AuditStore()
    gov = new GovernanceService(audit)
    secrets = new SecretStore()
    // Provision the backend credentials the mock toolset references by authRef.
    secrets.provide('erpnext-svc', { kind: 'token', value: 'mock-erpnext' })
    secrets.provide('gitlab-svc', { kind: 'bearer', value: 'mock-gitlab' })
    gateway = build(mockToolset())
  })

  it('lists only the enabled curated surface, contract-only (no handler leaked)', () => {
    const list = gateway.list()
    expect(list).toHaveLength(mockToolset().length)
    expect(list).toContainEqual(
      expect.objectContaining({ name: 'kb.search', axis: 'kb', kind: 'read', action: 'kb.search' }),
    )
    expect(list.every((t) => !('handler' in t))).toBe(true)
  })

  it('hides a disabled tool from the surface and refuses to invoke it', async () => {
    const svc = build([
      {
        name: 'x.read',
        axis: 'kb',
        kind: 'read',
        action: 'x.read',
        title: 'x',
        enabled: false,
        handler: () => 1,
      },
    ])
    expect(svc.list()).toHaveLength(0)
    await expect(svc.invoke({ identity: wang, tool: 'x.read' })).rejects.toThrow(NotFoundException)
    expect(audit.list().some((e) => e.target === 'x.read' && e.outcome === 'denied')).toBe(true)
  })

  it('invokes a read tool through the envelope and audits one ok entry', async () => {
    const result = await gateway.invoke({ identity: wang, tool: 'kb.search', input: { q: 'sepa' } })
    expect(result.outcome).toBe('ok')
    expect(result.data).toMatchObject({ query: 'sepa', asOf: expect.any(String) })
    const log = audit.list({ actor: 'wang' })
    expect(log).toHaveLength(1)
    expect(log[0]).toMatchObject({ action: 'kb.search', target: 'kb.search', outcome: 'ok' })
  })

  it('registers write tools on the bounded-write allow-list and invokes them', async () => {
    expect(gov.isWriteAllowed('relay.advance')).toBe(true)
    const result = await gateway.invoke({
      identity: wang,
      tool: 'erpnext.relay.create',
      input: { title: 'New ticket' },
    })
    expect(result.data).toMatchObject({ created: true, title: 'New ticket' })
  })

  it('rejects an unknown tool with a clean error and a denied audit entry', async () => {
    await expect(gateway.invoke({ identity: wang, tool: 'erpnext.relay.delete' })).rejects.toThrow(
      NotFoundException,
    )
    expect(
      audit.list().some((e) => e.target === 'erpnext.relay.delete' && e.outcome === 'denied'),
    ).toBe(true)
  })

  it('refuses to register a destructive write tool (no delete reaches the surface)', () => {
    expect(() =>
      build([
        {
          name: 'erpnext.relay.delete',
          axis: 'erpnext',
          kind: 'write',
          action: 'relay.delete',
          title: 'del',
          handler: () => 1,
        },
      ]),
    ).toThrow()
  })

  it('refuses a duplicate tool registration', () => {
    expect(() => gateway.register(mockToolset()[0])).toThrow(/already registered/)
  })

  // UC-HARN-12: an attempt's search is only judged by whether its answer reached the artifacts, so
  // the audit row of an agent's kb.search keeps what was asked and which hits came back. Only for
  // the agent front end: a developer's editor searches are not recorded beyond the call itself.
  describe('the kb.search audit detail', () => {
    const searchTool = (hits: unknown[]): GatewayTool => ({
      name: 'kb.search',
      axis: 'kb',
      kind: 'read',
      action: 'kb.search',
      title: 'search',
      handler: () => ({ query: 'q', hits }),
    })

    it('records the query and the hit citations on an agent call', async () => {
      const svc = build([
        searchTool([{ citation: 'confluence://a#x' }, { citation: 'confluence://b#y' }]),
      ])
      await svc.invoke({
        identity: wang,
        tool: 'kb.search',
        input: { q: 'counter reset' },
        runId: 'attempt:5',
        callerKind: 'agent',
      })
      const row = audit.list().find((e) => e.action === 'kb.search' && e.outcome === 'ok')
      expect(row?.detail).toEqual({
        query: 'counter reset',
        hits: ['confluence://a#x', 'confluence://b#y'],
      })
    })

    it('records nothing beyond the call on an editor call or a call with no front end', async () => {
      const svc = build([searchTool([{ citation: 'confluence://a#x' }])])
      await svc.invoke({
        identity: wang,
        tool: 'kb.search',
        input: { q: 'x' },
        callerKind: 'editor',
      })
      await svc.invoke({ identity: wang, tool: 'kb.search', input: { q: 'x' } })
      const rows = audit.list().filter((e) => e.action === 'kb.search')
      expect(rows).toHaveLength(2)
      expect(rows.every((e) => e.detail === undefined)).toBe(true)
    })
  })

  it('threads runId through to the audit trace', async () => {
    await gateway.invoke({
      identity: wang,
      tool: 'kb.search',
      input: { q: 'sepa' },
      runId: 'run-7',
    })
    expect(audit.list({ runId: 'run-7' })).toHaveLength(1)
  })

  it('stamps the connector axis on every gateway call', async () => {
    await gateway.invoke({ identity: wang, tool: 'kb.search', input: { q: 'sepa' } })
    expect(audit.list({ axis: 'connector' })).toHaveLength(1)
    expect(audit.list({ axis: 'agent' })).toHaveLength(0)
  })

  it('carries agent attribution through to the audit record', async () => {
    await gateway.invoke({
      identity: { ...wang, via: 'agent' },
      tool: 'gitlab.mr.comment',
      input: { project: 'g/p', iid: '7', note: 'reviewed' },
      runId: 'run-9',
      attribution: { agent: 'reviewer', prompt: 'review this MR', skills: ['mr-review'] },
    })
    const [entry] = audit.list({ runId: 'run-9' })
    expect(entry.attribution).toMatchObject({ agent: 'reviewer', skills: ['mr-review'] })
  })

  it('resolves the connector credential server-side and never leaks it in the result', async () => {
    const resolve = jest.spyOn(secrets, 'resolve')
    const result = await gateway.invoke({
      identity: wang,
      tool: 'gitlab.mr.read',
      input: { project: 'g/p', iid: '7' },
    })
    expect(resolve).toHaveBeenCalledWith('gitlab-svc')
    expect(JSON.stringify(result)).not.toContain('mock-gitlab')
  })

  // Input validation used to hang off the MCP transport only (mcp-server.factory.ts:202). The REST
  // front door `POST /api/gateway/invoke` and the agent SPI both come in through `invoke()` and go
  // around it — and what they go around is precisely kb.search / kb.read / prompt.read, i.e. the
  // three where an empty q turns into `{hits: []}` without a degraded flag (design 2026-08-04 §6.1:
  // "found nothing" and "could not look at all" are indistinguishable). Moving the same rule into
  // invoke() leaves one single copy for both transports, and it does not change with the toolset
  // being a mock or the real implementation — the schema hangs off the tool name.
  describe('malformed input is refused here, not turned into an empty answer downstream', () => {
    // All three tools are registered as stubs under the same names: the mock toolset only has
    // kb.search, whereas this rule hangs off the **tool name** and is independent of the toolset
    // being a mock or the real implementation — using stubs pins that point down as well.
    const stub = (name: string, action: string): GatewayTool => ({
      name,
      axis: 'kb',
      kind: 'read',
      action,
      title: name,
      handler: () => ({ ok: true }),
    })
    const kbTools = (): ToolGatewayService =>
      build([
        stub('kb.search', 'kb.search'),
        stub('kb.read', 'kb.read'),
        stub('prompt.read', 'prompt.read'),
      ])

    it.each([
      ['kb.search', {}, '"q" is required'],
      ['kb.search', { q: '   ' }, '"q" must not be blank'],
      ['kb.search', { q: 'sepa', limit: 0 }, '"limit" must be >= 1'],
      ['kb.search', { q: 'sepa', limit: 1e9 }, '"limit" must be <= 30'],
      ['kb.read', {}, '"documentId" is required'],
      ['kb.read', { documentId: '  ' }, '"documentId" must not be blank'],
      ['prompt.read', {}, '"entry_point" is required'],
      ['prompt.read', { entry_point: 'commit', locale: 'fr' }, '"locale" must be one of'],
    ])('refuses %s %p', async (tool, input, message) => {
      const err = (await kbTools()
        .invoke({ identity: wang, tool, input })
        .catch((e: unknown) => e)) as Error
      expect(err).toBeInstanceOf(BadRequestException)
      expect(err.message).toContain(message)
    })

    // The other half, the other way round: the same three tools pass through as usual once the
    // arguments are right — the block of assertions above would also pass in full on "always throws".
    it.each([
      ['kb.search', { q: 'sepa', limit: 5 }],
      ['kb.read', { documentId: 'doc-1' }],
      ['prompt.read', { entry_point: 'commit', locale: 'de' }],
    ])('still invokes %s with input the schema accepts', async (tool, input) => {
      await expect(kbTools().invoke({ identity: wang, tool, input })).resolves.toMatchObject({
        outcome: 'ok',
      })
    })

    it('never reaches the handler with input the advertised schema rejects', async () => {
      const handler = jest.fn(() => ({ hits: [] }))
      const svc = build([
        { name: 'kb.search', axis: 'kb', kind: 'read', action: 'kb.search', title: 's', handler },
      ])
      await expect(svc.invoke({ identity: wang, tool: 'kb.search', input: {} })).rejects.toThrow(
        BadRequestException,
      )
      expect(handler).not.toHaveBeenCalled()
    })

    // Recorded the same way as an "unknown tool": a refusal has to leave a trace, and as `denied`.
    // Recorded as ok, whoever goes through the audit later sees "it was looked up, it succeeded";
    // not recorded at all, knocking on this door with bad arguments over and over is invisible.
    it('audits the refusal as denied, naming the tool', async () => {
      await gateway.invoke({ identity: wang, tool: 'kb.search', input: {} }).catch(() => undefined)
      expect(audit.list().some((e) => e.target === 'kb.search' && e.outcome === 'denied')).toBe(
        true,
      )
      expect(audit.list().some((e) => e.outcome === 'ok')).toBe(false)
    })

    // `input` is typed as a record but arrives as whatever a caller parsed. An array or a string used
    // to pass straight through to a tool with no schema (the validator answered `[]`), and to throw a
    // TypeError for one with a schema. Refused at this door now, as denied, before any handler runs.
    it('refuses input that is not an object, whether or not the tool has a schema', async () => {
      const handler = jest.fn(() => ({ created: true }))
      const svc = build([
        { name: 'x.write', axis: 'erpnext', kind: 'write', action: 'x.write', title: 'x', handler },
      ])
      for (const input of [['a'], 'a']) {
        await expect(
          svc.invoke({ identity: wang, tool: 'x.write', input: input as never }),
        ).rejects.toThrow(BadRequestException)
      }
      expect(handler).not.toHaveBeenCalled()
      expect(
        audit.list().filter((e) => e.target === 'x.write' && e.outcome === 'denied'),
      ).toHaveLength(2)
    })

    // A call that carries no `input` at all is a real shape, not a constructed one:
    // `GatewayController.invoke` passes `body.input` straight down, and when a client omits that
    // field it is undefined. What is wanted is the same 400 sentence, not a dereference on
    // undefined that turns into a 500.
    it('refuses a call that omits input entirely, with the same sentence', async () => {
      const err = (await kbTools()
        .invoke({ identity: wang, tool: 'kb.search' })
        .catch((e: unknown) => e)) as Error
      expect(err).toBeInstanceOf(BadRequestException)
      expect(err.message).toContain('"q" is required')
    })

    // The refusal row has to be attributable to the run that started it. The refusal at the door
    // used to assemble a literal that lacked axis/attribution, so once an agent-driven call was
    // refused, the REQ-0021 trace broke at the very step that needs it most — and broke silently.
    it('carries the run id and its attribution onto the refusal row', async () => {
      await kbTools()
        .invoke({
          identity: { ...wang, via: 'agent' },
          tool: 'kb.search',
          input: {},
          runId: 'run-11',
          attribution: { agent: 'reviewer', prompt: 'p', skills: [] },
        })
        .catch(() => undefined)
      const [entry] = audit.list({ runId: 'run-11' })
      expect(entry).toMatchObject({
        outcome: 'denied',
        axis: 'connector',
        attribution: { agent: 'reviewer' },
      })
    })

    // Do not refuse too much: tools the catalogue has no schema for (the connector/write-back
    // batch) change in no way at all — the validator returns [] for them, and "no schema" must not
    // be read as "everything is invalid".
    it('leaves a tool the MCP catalogue has no schema for exactly as it was', async () => {
      const result = await gateway.invoke({
        identity: wang,
        tool: 'erpnext.relay.create',
        input: { title: 'New ticket' },
      })
      expect(result.data).toMatchObject({ created: true })
    })

    it('accepts a call with no input at all when the tool declares no required argument', async () => {
      const svc = build([
        {
          name: 'erpnext.relay.search',
          axis: 'erpnext',
          kind: 'read',
          action: 'relay.search',
          title: 'r',
          handler: () => ({ ok: true }),
        },
      ])
      await expect(
        svc.invoke({ identity: wang, tool: 'erpnext.relay.search' }),
      ).resolves.toMatchObject({ outcome: 'ok' })
    })
  })

  it('fails closed when a tool references an unprovisioned credential', async () => {
    secrets = new SecretStore() // nothing provisioned
    const svc = build([
      {
        name: 'erpnext.relay.search',
        axis: 'erpnext',
        kind: 'read',
        action: 'relay.search',
        title: 'read',
        authRef: 'missing-svc',
        handler: () => ({ ok: true }),
      },
    ])
    await expect(svc.invoke({ identity: wang, tool: 'erpnext.relay.search' })).rejects.toThrow(
      /missing-svc/,
    )
    expect(audit.list().some((e) => e.outcome === 'error')).toBe(true)
  })
})
