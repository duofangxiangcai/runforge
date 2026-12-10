import { ConfigService } from '@nestjs/config'
import { IntegrationSettings } from '../core/settings/integration-settings'
import { CONNECTOR_CLIENT_CONFIGURED, CONNECTOR_ORIGIN } from './connector-access.service'
import { ConnectorCredentialsModule } from './connector-credentials.module'
import { ConnectorOAuthService } from './oauth/connector-oauth.service'
import { CONNECTOR_MASTER_KEY } from './encrypted-connector-credential-store'

interface FactoryProvider {
  provide: unknown
  useFactory?: (...args: never[]) => unknown
}

// Same wiring guarantee as ../terminal/terminal.module.spec.ts, and it is worth pinning twice: the
// two keys are read in two different modules, and fixing one while leaving the other is enough to
// keep the whole service from booting. See that file for why an unset key is a legitimate state.
const masterKeyFactory = (): ((config: ConfigService) => unknown) => {
  const providers = (Reflect.getMetadata('providers', ConnectorCredentialsModule) ??
    []) as FactoryProvider[]
  const found = providers.find((p) => p && p.provide === CONNECTOR_MASTER_KEY)
  if (!found?.useFactory) {
    throw new Error('ConnectorCredentialsModule declares no factory for CONNECTOR_MASTER_KEY')
  }
  return found.useFactory as (config: ConfigService) => unknown
}

const configWith = (value: string | undefined) =>
  ({
    get: (name: string) => (name === 'CONNECTOR_SECRET_KEY' ? value : undefined),
    getOrThrow: (name: string) => {
      const v = name === 'CONNECTOR_SECRET_KEY' ? value : undefined
      if (v === undefined) throw new Error(`Configuration key "${name}" does not exist`)
      return v
    },
  }) as unknown as ConfigService

describe('ConnectorCredentialsModule master key wiring', () => {
  it('starts with no key when CONNECTOR_SECRET_KEY is unset', () => {
    expect(masterKeyFactory()(configWith(undefined))).toBeNull()
  })

  it('parses a configured key into the 32 bytes AES-256 wants', () => {
    expect(masterKeyFactory()(configWith('b'.repeat(64)))).toHaveLength(32)
  })

  it('still refuses to start on a key that is present but malformed', () => {
    expect(() => masterKeyFactory()(configWith('nope'))).toThrow(/CONNECTOR_SECRET_KEY/)
  })
})

describe('ConnectorCredentialsModule OAuth client wiring', () => {
  it("answers CONNECTOR_CLIENT_CONFIGURED from the OAuth service's live client check", () => {
    const providers = (Reflect.getMetadata('providers', ConnectorCredentialsModule) ?? []) as {
      provide?: unknown
      inject?: unknown[]
      useFactory?: (o: Pick<ConnectorOAuthService, 'clientConfigured'>) => unknown
    }[]
    const found = providers.find((p) => p?.provide === CONNECTOR_CLIENT_CONFIGURED)
    expect(found?.inject).toEqual([ConnectorOAuthService])
    const check = found!.useFactory!({ clientConfigured: (c) => c === 'gitlab' }) as (
      c: string,
    ) => boolean
    expect([check('gitlab'), check('erpnext')]).toEqual([true, false])
  })
})

describe('ConnectorCredentialsModule origin wiring', () => {
  it('answers CONNECTOR_ORIGIN with the origin of the base URL in effect now', () => {
    const providers = (Reflect.getMetadata('providers', ConnectorCredentialsModule) ?? []) as {
      provide?: unknown
      inject?: unknown[]
      useFactory?: (s: IntegrationSettings) => (c: string) => string | null
    }[]
    const found = providers.find((p) => p?.provide === CONNECTOR_ORIGIN)
    expect(found?.inject).toEqual([IntegrationSettings])
    const origin = found!.useFactory!(
      new IntegrationSettings([], { GITLAB_BASE_URL: 'https://gitlab.example/sub/' }),
    )
    expect([origin('gitlab'), origin('erpnext')]).toEqual(['https://gitlab.example', null])
  })
})
