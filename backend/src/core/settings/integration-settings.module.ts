import { Global, Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { parseOptionalMasterKey } from '../crypto/aes-gcm'
import { IntegrationSettings } from './integration-settings'
import {
  INTEGRATION_SETTINGS_MASTER_KEY,
  IntegrationSettingsStore,
} from './integration-settings.store'

// `core/settings`: the effective integration settings, loaded from the database in onModuleInit. Global so feature modules inject
// `IntegrationSettings` without importing this module. PG_POOL comes from the global DatabaseModule
// and may be null: settings are then env-only and every write answers 503.
@Global()
@Module({
  providers: [
    {
      provide: INTEGRATION_SETTINGS_MASTER_KEY,
      inject: [ConfigService],
      // Shares CONNECTOR_SECRET_KEY (the AAD scope keeps the tables apart). Unset switches secret
      // persistence off; malformed still refuses to start.
      useFactory: (config: ConfigService) =>
        parseOptionalMasterKey(config.get<string>('CONNECTOR_SECRET_KEY'), 'CONNECTOR_SECRET_KEY'),
    },
    IntegrationSettingsStore,
    { provide: IntegrationSettings, useFactory: () => new IntegrationSettings([]) },
  ],
  exports: [IntegrationSettings, IntegrationSettingsStore],
})
export class IntegrationSettingsModule implements OnModuleInit, OnModuleDestroy {
  private stopListening: (() => Promise<void>) | undefined

  constructor(
    private readonly store: IntegrationSettingsStore,
    private readonly settings: IntegrationSettings,
  ) {}

  // Rows are loaded in a lifecycle hook, never while the graph compiles, so building the module
  // graph does not touch Postgres. A database failure propagates and aborts init. The LISTEN starts
  // first, so a write by another process between the two is not missed; from then on every write,
  // this process's and the other role's (APP_ROLE=api|worker), reaches the snapshot through it.
  async onModuleInit(): Promise<void> {
    this.stopListening = await this.store.listen(this.settings)
    try {
      await this.store.refresh(this.settings)
    } catch (e) {
      await this.onModuleDestroy()
      throw e
    }
  }

  async onModuleDestroy(): Promise<void> {
    const stop = this.stopListening
    this.stopListening = undefined
    await stop?.()
  }
}
