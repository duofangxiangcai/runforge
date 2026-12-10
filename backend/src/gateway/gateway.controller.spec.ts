import {
  BadRequestException,
  NotFoundException,
  RequestMethod,
  UnauthorizedException,
} from '@nestjs/common'
import { HTTP_CODE_METADATA, METHOD_METADATA } from '@nestjs/common/constants'
import { AuditStore } from '../core/audit/audit.store'
import { AuthService } from '../core/governance/auth.service'
import { GovernanceService } from '../core/governance/governance.service'
import { mockExtensions } from '../core/registry/mock-extensions'
import { RegistryService } from '../core/registry/registry.service'
import { SecretStore } from '../core/secrets/secret-store'
import { GatewayController } from './gateway.controller'
import { mockToolset } from './mock-toolset'
import { ToolGatewayService } from './tool-gateway.service'

describe('GatewayController (front-door authentication)', () => {
  let auth: AuthService
  let gateway: ToolGatewayService
  let registry: RegistryService
  let controller: GatewayController

  beforeEach(() => {
    const audit = new AuditStore()
    const gov = new GovernanceService(audit)
    const secrets = new SecretStore()
    secrets.provide('erpnext-svc', { kind: 'token', value: 'mock-erpnext' })
    secrets.provide('gitlab-svc', { kind: 'bearer', value: 'mock-gitlab' })
    auth = new AuthService()
    auth.register('tok-wang', { username: 'wang', role: 'CN Developer', side: 'CN' })
    gateway = new ToolGatewayService(gov, audit, secrets, mockToolset())
    gateway.onModuleInit()
    registry = new RegistryService()
    registry.registerAll(mockExtensions())
    controller = new GatewayController(gateway, auth, registry)
  })

  it('rejects an unauthenticated tools listing', () => {
    expect(() => controller.tools(undefined)).toThrow(UnauthorizedException)
  })

  it('lists the curated surface for an authenticated client', () => {
    expect(controller.tools('Bearer tok-wang')).toHaveLength(mockToolset().length)
  })

  it('rejects an unauthenticated invoke (before any tool is reached)', () => {
    expect(() => controller.invoke({ tool: 'kb.search' }, undefined)).toThrow(UnauthorizedException)
  })

  it('resolves the principal from the token, not from any client-supplied identity', async () => {
    // A spoofed identity in the body must be ignored — only the token decides who acts. The body
    // type omits `identity`; we cast to feed a spoof through, proving the controller drops it.
    const spoofed = {
      tool: 'kb.search',
      input: { q: 'sepa' },
      identity: { username: 'attacker', role: 'x' },
    } as unknown as Parameters<GatewayController['invoke']>[0]
    const result = await controller.invoke(spoofed, 'Bearer tok-wang')
    expect(result.outcome).toBe('ok')
  })

  it('accepts the demo seam token in the body when no Authorization header is present', async () => {
    const result = await controller.invoke(
      { tool: 'kb.search', input: { q: 'sepa' }, token: 'tok-wang' },
      undefined,
    )
    expect(result.outcome).toBe('ok')
  })

  it('rejects an unauthenticated extensions listing', () => {
    expect(() => controller.extensions(undefined)).toThrow(UnauthorizedException)
  })

  it('lists the curated extension surface (disabled + deprecated hidden) for an authenticated client', () => {
    const ids = controller.extensions('Bearer tok-wang').map((d) => d.id)
    expect(ids).toContain('erpnext-relay')
    expect(ids).toContain('gitlab')
    expect(ids).toContain('diagram-agent')
    expect(ids).not.toContain('confluence-kb') // disabled
    expect(ids).not.toContain('review-agent-v1') // deprecated
  })

  it('resolves a deprecated extension by id (binding survives, replacedBy visible)', () => {
    const d = controller.extension('review-agent-v1', 'Bearer tok-wang')
    expect(d.status).toBe('deprecated')
    expect(d.replacedBy).toBe('review-agent-v2')
  })

  it('404s a disabled or unknown extension', () => {
    expect(() => controller.extension('confluence-kb', 'Bearer tok-wang')).toThrow(
      NotFoundException,
    )
    expect(() => controller.extension('nope', 'Bearer tok-wang')).toThrow(NotFoundException)
  })

  // The third door, and the reason the documentation agent's admission fails closed rather than
  // defaulting: this route builds a context by hand and there is no front end to put in it. The test
  // pins the ABSENCE, so a later hand that fills the field in to make something compile reddens here.
  describe('the declared caller kind on the HTTP route', () => {
    it('builds a context that carries no caller kind at all', async () => {
      const invoke = jest.spyOn(gateway, 'invoke')
      await controller.invoke({ tool: 'kb.search', input: { q: 'sepa' } }, 'Bearer tok-wang')
      expect(invoke).toHaveBeenCalledTimes(1)
      expect(invoke.mock.calls[0][0]).not.toHaveProperty('callerKind')
      invoke.mockRestore()
    })

    it('drops a caller kind supplied in the body, the way it drops a supplied identity', async () => {
      const invoke = jest.spyOn(gateway, 'invoke')
      const spoofed = {
        tool: 'kb.search',
        input: { q: 'sepa' },
        callerKind: 'editor',
      } as unknown as Parameters<GatewayController['invoke']>[0]
      await controller.invoke(spoofed, 'Bearer tok-wang')
      expect(invoke.mock.calls[0][0]).not.toHaveProperty('callerKind')
      invoke.mockRestore()
    })
  })

  // No ValidationPipe runs in this app, so the body is what the parser produced. A null body used to
  // throw a TypeError (500) and an array `input` reached the gateway; both are a 400 now.
  describe('the invoke body', () => {
    type Body = Parameters<GatewayController['invoke']>[0]

    it('refuses a body that is not an object', () => {
      expect(() => controller.invoke(null as unknown as Body, 'Bearer tok-wang')).toThrow(
        BadRequestException,
      )
    })

    it('refuses an input that is not an object', () => {
      const body = { tool: 'kb.search', input: ['sepa'] } as unknown as Body
      expect(() => controller.invoke(body, 'Bearer tok-wang')).toThrow(BadRequestException)
    })

    it('still authenticates before it looks at the body', () => {
      expect(() => controller.invoke({ tool: 7 } as unknown as Body, undefined)).toThrow(
        UnauthorizedException,
      )
    })

    // A tool run creates nothing, so the wire status is 200 rather than Nest's POST default of 201.
    it('answers 200, not 201', () => {
      const handler = GatewayController.prototype.invoke
      expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(RequestMethod.POST)
      expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler)).toBe(200)
    })
  })
})
