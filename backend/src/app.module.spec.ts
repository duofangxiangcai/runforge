// `openid-client` ships ESM only and this repo's ts-jest transform does not reach into
// `node_modules`, so importing `AppModule` (→ `AuthModule` → `OidcService`) throws
// "Cannot use import statement outside a module" before any assertion runs. The same factory
// `auth/oidc/oidc.service.spec.ts` uses, trimmed to the names the module body touches: nothing here
// calls the provider, it only has to be constructible.
jest.mock('openid-client', () => ({
  discovery: async () => ({}),
  buildAuthorizationUrl: () => new URL('https://example.invalid/auth'),
  authorizationCodeGrant: async () => ({ claims: () => ({}) }),
  randomState: () => 'STATE',
  randomNonce: () => 'NONCE',
  randomPKCECodeVerifier: () => 'VERIFIER',
  calculatePKCECodeChallenge: async () => 'CHALLENGE',
  allowInsecureRequests: () => {},
}))

import type { TestingModule } from '@nestjs/testing'
import { Test } from '@nestjs/testing'
import { AppModule } from './app.module'
import { ConnectorOAuthService } from './connector-credentials/oauth/connector-oauth.service'
import { HumanActionsService } from './engine/hac/human-actions.service'
import { HacController } from './engine/hac/hac.controller'
import { IntegrationSettingsService } from './integration-settings-api/integration-settings.service'

/**
 * The root module, built the way the process builds it. A per-file test cannot see a module nothing
 * imports, or an `@Optional()` port nobody binds; only the composed graph can.
 *
 * `compile()` and not `init()`: building the graph needs no database, `onModuleInit` hooks do.
 */
describe('the application graph', () => {
  let moduleRef: TestingModule

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile()
  }, 120000)

  afterAll(async () => {
    await moduleRef.close()
  })

  it('carries the one human action endpoint (HAC)', () => {
    expect(moduleRef.get(HacController, { strict: false })).toBeInstanceOf(HacController)
  })

  // Every downward port of HAC is `@Optional()`: an unbound one refuses its actions instead of failing
  // the boot, so only the composed graph shows that each owner really binds its token.
  it('binds every downward port HAC calls', () => {
    const hac = moduleRef.get(HumanActionsService, { strict: false }) as unknown as Record<
      string,
      unknown
    >
    for (const port of [
      'eng',
      'vex',
      'external',
      'operatorEffects',
      'sweep',
      'model',
      'satSwitches',
      'advisor',
    ]) {
      expect([port, hac[port] !== undefined && hac[port] !== null]).toEqual([port, true])
    }
  })

  // Both are `@Optional()` on `IntegrationSettingsService`: a missing binding would drop the OAuth
  // block from Test connection and the rejected-client row from the Admin page without failing boot.
  it('hands the settings page the OAuth client probe and the OAuth service', () => {
    const settings = moduleRef.get(IntegrationSettingsService, { strict: false }) as unknown as {
      oauth?: unknown
      tester: { oauthProbe?: unknown }
    }
    expect(settings.oauth).toBe(moduleRef.get(ConnectorOAuthService, { strict: false }))
    expect(settings.oauth).toBeInstanceOf(ConnectorOAuthService)
    expect(typeof settings.tester.oauthProbe).toBe('function')
  })
})
