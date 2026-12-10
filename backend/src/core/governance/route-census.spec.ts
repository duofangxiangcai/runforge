// openid-client is ESM only; see app.module.spec.ts. Nothing here calls it.
jest.mock('openid-client', () => ({}))

import { Controller, Get, Post, RequestMethod } from '@nestjs/common'
import { METHOD_METADATA, MODULE_METADATA, PATH_METADATA } from '@nestjs/common/constants'
import { APP_GUARD } from '@nestjs/core'
import { AppModule } from '../../app.module'
import { ACCESS_KEY, Access } from './access.decorator'
import type { AccessSpec } from './access.decorator'
import { AccessGuard } from './access.guard'
import { AuthGuard } from './auth.guard'
import { KNOWN_OPEN_ROUTES, Public, PUBLIC_KIND_KEY } from './public.decorator'

type Cls = new (...args: never[]) => object

// Every controller reachable from AppModule, read from module metadata (no DI, nothing booted).
function realControllers(): Cls[] {
  const seen = new Set<unknown>()
  const found = new Set<Cls>()
  const walk = (mod: unknown): void => {
    const ref = (mod as { forwardRef?: () => unknown })?.forwardRef?.() ?? mod
    const cls = (ref as { module?: unknown }).module ?? ref
    if (!cls || seen.has(cls)) return
    seen.add(cls)
    const meta = (key: string): unknown[] => [
      ...((Reflect.getMetadata(key, cls as object) as unknown[]) ?? []),
      ...(((ref as Record<string, unknown>)[key] as unknown[]) ?? []),
    ]
    meta(MODULE_METADATA.CONTROLLERS).forEach((c) => found.add(c as Cls))
    meta(MODULE_METADATA.IMPORTS).forEach(walk)
  }
  walk(AppModule)
  return [...found]
}

// "Controller" when the marker is class-level, "Controller.handler" when only a handler carries it.
// Value: the kind, or null for a route the global guard covers.
function census(controllers: Cls[]): { guarded: string[]; open: Record<string, string> } {
  const guarded: string[] = []
  const open: Record<string, string> = {}
  for (const cls of controllers) {
    const classKind = Reflect.getMetadata(PUBLIC_KIND_KEY, cls) as string | undefined
    if (classKind && Reflect.hasMetadata(PATH_METADATA, cls)) open[cls.name] = classKind
    for (const name of Object.getOwnPropertyNames(cls.prototype)) {
      const fn = (cls.prototype as Record<string, unknown>)[name]
      if (typeof fn !== 'function' || !Reflect.hasMetadata(METHOD_METADATA, fn)) continue
      const kind = Reflect.getMetadata(PUBLIC_KIND_KEY, fn) as string | undefined
      if (kind && !classKind) open[`${cls.name}.${name}`] = kind
      if (!kind && !classKind) guarded.push(`${cls.name}.${name}`)
    }
  }
  return { guarded, open }
}

// Non-public non-GET routes with no @Access policy (class-level or method-level; the method wins).
// A GET may stay undeclared: reads are not listed unless they declare a policy themselves.
function undeclared(controllers: Cls[]): string[] {
  const out: string[] = []
  for (const cls of controllers) {
    const classSpec = Reflect.getMetadata(ACCESS_KEY, cls) as AccessSpec | undefined
    const classPublic = Reflect.getMetadata(PUBLIC_KIND_KEY, cls) as string | undefined
    for (const name of Object.getOwnPropertyNames(cls.prototype)) {
      const fn = (cls.prototype as Record<string, unknown>)[name]
      if (typeof fn !== 'function' || !Reflect.hasMetadata(METHOD_METADATA, fn)) continue
      if (Reflect.getMetadata(METHOD_METADATA, fn) === RequestMethod.GET) continue
      if (classPublic || Reflect.getMetadata(PUBLIC_KIND_KEY, fn)) continue
      const spec = (Reflect.getMetadata(ACCESS_KEY, fn) as AccessSpec | undefined) ?? classSpec
      if (!spec || (spec.policy === 'service-checked' && !spec.text))
        out.push(`${cls.name}.${name}`)
    }
  }
  return out
}

// Every route (any verb) whose effective policy is `admin`, i.e. the ones AccessGuard refuses for
// a non-admin. Pinned below so widening or narrowing who may call a route is a reviewed diff.
function adminRoutes(controllers: Cls[]): string[] {
  const out: string[] = []
  for (const cls of controllers) {
    const classSpec = Reflect.getMetadata(ACCESS_KEY, cls) as AccessSpec | undefined
    for (const name of Object.getOwnPropertyNames(cls.prototype)) {
      const fn = (cls.prototype as Record<string, unknown>)[name]
      if (typeof fn !== 'function' || !Reflect.hasMetadata(METHOD_METADATA, fn)) continue
      const spec = (Reflect.getMetadata(ACCESS_KEY, fn) as AccessSpec | undefined) ?? classSpec
      if (spec?.policy === 'admin') out.push(`${cls.name}.${name}`)
    }
  }
  return out.sort()
}

// The complete list of routes reachable without a session. A new entry is a deliberate, reviewed
// diff here; a marker that disappears from a route listed here turns this red.
const EXPECTED_OPEN: Record<string, string> = {
  // STO artifact upload from a runner Pod: the Attempt token (RUNNER_TOKEN_VERIFIER).
  ArtifactUploadController: 'attempt-token',
  'AuthController.login': 'login',
  'AuthController.logout': 'login',
  'AuthController.streamTicket': 'stream-ticket',
  // The system's redirect back carries no bearer; the flow cookie and its state authenticate it.
  'ConnectorOAuthController.callback': 'login',
  HealthController: 'probe',
  // HLT /livez /readyz /startupz /metrics.
  HltProbesController: 'probe',
  'InboxController.stream': 'stream-ticket',
  'KbEventsController.wiki': 'webhook-secret',
  'McpController.delete': 'mcp-person',
  'McpController.deleteAttempt': 'mcp-pod',
  'McpController.get': 'mcp-person',
  'McpController.getAttempt': 'mcp-pod',
  'McpController.post': 'mcp-person',
  'McpController.postAttempt': 'mcp-pod',
  'McpController.resourceMetadata': 'mcp-person',
  // MGW alias endpoints the Agent CLI calls: the Attempt's model token.
  MgwAliasController: 'attempt-token',
  ModelBridgeController: 'webhook-secret',
  // The model gateway's pass-through: its own `aiw1.` token, checked by the controller (I-10).
  'ModelGatewayController.chatCompletions': 'webhook-secret',
  'ModelGatewayController.messages': 'webhook-secret',
  'ModelGatewayController.countTokens': 'webhook-secret',
  // Restart readiness: loopback callers only, anything else gets a 404.
  'ModelGatewayController.readiness': 'probe',
  OidcController: 'login',
  // RNR runner endpoints (started/heartbeat/result): the Attempt token (D-13.1).
  RunnerEndpointsController: 'attempt-token',
  // CAP SessionHost poll: the host token (sha256 stored), checked by the controller.
  SessionHostController: 'attempt-token',
  // SWP webhook intake (GitLab / Jira / ERPNext): per-source secret, verified before the inbox (D-13.2).
  WebhookController: 'webhook-secret',
}

const EXPECTED_ADMIN: string[] = [
  'AgentController.setBinding',
  'BroadcastController.broadcast',
  'CoverageController.refresh',
  'DiagnosticsController.run',
  // HAC: an Attempt's transcript Artifact holds the agent's whole session (old transcripts' rule: admin).
  'HacController.transcript',
  'IntegrationSettingsController.list',
  'IntegrationSettingsController.lookup',
  'IntegrationSettingsController.reset',
  'IntegrationSettingsController.save',
  'IntegrationSettingsController.test',
  'ProjectsController.addMember',
  'ProjectsController.archive',
  'ProjectsController.copy',
  'ProjectsController.create',
  'ProjectsController.removeMember',
  'ProjectsController.update',
  // SAT: a Run recording exports every record of the Run (kill switches moved to POST /api/actions).
  'SatController.record',
  // STO: erase a ticket's data (D-13.6).
  'StoEraseController.erase',
]

describe('route census', () => {
  const controllers = realControllers()

  it('walks a plausible number of real controllers', () => {
    expect(controllers.length).toBeGreaterThan(40)
  })

  it('registers AuthGuard as a global APP_GUARD, so every unmarked route is covered', () => {
    const providers = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, AppModule) as {
      provide?: unknown
      useClass?: unknown
    }[]
    expect(providers).toContainEqual({ provide: APP_GUARD, useClass: AuthGuard })
  })

  it('registers AccessGuard as a global APP_GUARD after AuthGuard', () => {
    const providers = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, AppModule) as {
      provide?: unknown
      useClass?: unknown
    }[]
    const guards = providers.filter((p) => p.provide === APP_GUARD).map((p) => p.useClass)
    expect(guards).toEqual([AuthGuard, AccessGuard])
  })

  it('declares an @Access policy on every non-GET route that is not @Public', () => {
    expect(undeclared(controllers)).toEqual([])
  })

  it('enforces admin on exactly the expected routes', () => {
    expect(adminRoutes(controllers)).toEqual(EXPECTED_ADMIN)
  })

  it('exposes exactly the expected open routes, each with a marker', () => {
    expect(census(controllers).open).toEqual(EXPECTED_OPEN)
  })

  it('keeps the probe and MCP lane controllers in step with KNOWN_OPEN_ROUTES', () => {
    const open = census(controllers).open
    const noCredential = Object.entries(open)
      .filter(([, kind]) => ['probe', 'mcp-person', 'mcp-pod'].includes(kind))
      .map(([name, kind]) => `${kind}:${name.split('.')[0]}`)
    const known = KNOWN_OPEN_ROUTES.map(({ kind, controller }) => `${kind}:${controller}`)
    // Several handlers of one controller carry the same kind: compare the distinct pairs.
    expect([...new Set(noCredential)].sort()).toEqual([...known].sort())
  })

  describe('proves it can go red (fixtures)', () => {
    @Controller('fx-a')
    class MarkedFixture {
      @Get('x')
      @Public('probe')
      x() {}
    }
    @Controller('fx-a')
    class UnmarkedFixture {
      @Get('x')
      x() {}
      @Post('y')
      @Public('login')
      y() {}
    }

    it('lists a non-GET route without a policy, honouring class and method declarations', () => {
      @Controller('fx-b')
      @Access('authenticated')
      class ClassLevel {
        @Post('a')
        a() {}
        @Post('b')
        @Access('service-checked', 'owner check in the service')
        b() {}
      }
      @Controller('fx-c')
      class Bare {
        @Post('a')
        a() {}
        @Get('r')
        r() {}
        @Post('l')
        @Public('login')
        l() {}
        @Post('s')
        @Access('admin')
        s() {}
      }
      expect(undeclared([ClassLevel, Bare])).toEqual(['Bare.a'])
    })

    it('lists an unmarked route as guarded rather than open', () => {
      const { guarded, open } = census([UnmarkedFixture])
      expect(guarded).toEqual(['UnmarkedFixture.x'])
      expect(open).toEqual({ 'UnmarkedFixture.y': 'login' })
    })

    it('differs from the expectation when a marker is missing or an open route appears', () => {
      // Expected as probe, but the fixture route carries no marker: the census no longer matches.
      expect(census([UnmarkedFixture]).open).not.toEqual({ 'UnmarkedFixture.x': 'probe' })
      // A new open route that nobody pinned is a mismatch as well.
      expect(census([MarkedFixture]).open).not.toEqual({})
    })
  })
})
