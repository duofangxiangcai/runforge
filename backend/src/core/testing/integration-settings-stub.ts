import type { DynamicModule } from '@nestjs/common'
import { IntegrationSettings } from '../settings/integration-settings'

class IntegrationSettingsStub {}

// The global `IntegrationSettings` for a spec that compiles a module on its own, without
// `IntegrationSettingsModule` (whose store needs a database): env-only settings over `env`.
export function integrationSettingsStub(env: NodeJS.ProcessEnv = {}): DynamicModule {
  return {
    module: IntegrationSettingsStub,
    global: true,
    providers: [{ provide: IntegrationSettings, useValue: new IntegrationSettings([], env) }],
    exports: [IntegrationSettings],
  }
}
