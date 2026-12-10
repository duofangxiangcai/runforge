import { Logger, Module, OnApplicationBootstrap } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { parseOptionalMasterKey } from '../core/crypto/aes-gcm'
import { GovernanceService } from '../core/governance/governance.service'
import { CredentialStore } from './credential-store'
import { EncryptedCredentialStore, TERMINAL_MASTER_KEY } from './encrypted-credential-store'
import { KnownHostStore } from './known-host-store'
import { PostgresKnownHostStore } from './postgres-known-host-store'
import { PostgresProfileStore } from './postgres-profile-store'
import { ProfileStore } from './profile-store'
import { MockSshProxy, SSH_PROXY } from './ssh-proxy.port'
import { Ssh2Proxy } from './ssh2-proxy'
import { ALLOWED_TARGETS_ENV } from './target-policy'
import { TerminalController } from './terminal.controller'
import { TerminalGateway } from './terminal.gateway'
import { TerminalService } from './terminal.service'

// The real-terminal app (DESIGN-0022 / REQ-0022). Profile CRUD + the governed session lifecycle.
// Profiles persist in Postgres (`PostgresProfileStore`) and SSH credentials are stored encrypted
// (`EncryptedCredentialStore`, AES-256-GCM keyed by TERMINAL_SECRET_KEY). The `SSH_PROXY` seam is
// env-gated: `TERMINAL_SSH_PROXY=real` binds the live `Ssh2Proxy` (PTY over the WS gateway), otherwise
// the offline `MockSshProxy`. Known host keys persist in `terminal_known_host`.
//
// Bounded-write registration runs in `onApplicationBootstrap`, after the stores have created their
// tables. No profiles are seeded — users create their own via the Connection Settings UI.
@Module({
  controllers: [TerminalController],
  providers: [
    TerminalService,
    PostgresProfileStore,
    { provide: ProfileStore, useExisting: PostgresProfileStore },
    EncryptedCredentialStore,
    { provide: CredentialStore, useExisting: EncryptedCredentialStore },
    {
      provide: TERMINAL_MASTER_KEY,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        // `.get`, not `.getOrThrow`: this factory runs while the module is constructed, so a
        // missing key used to stop the WHOLE service from booting over a feature nobody had
        // switched on. Unset now means credential custody is off (EncryptedCredentialStore answers
        // 503 and names this variable); a key that is present but malformed still fails here.
        parseOptionalMasterKey(config.get<string>('TERMINAL_SECRET_KEY'), 'TERMINAL_SECRET_KEY'),
    },
    PostgresKnownHostStore,
    { provide: KnownHostStore, useExisting: PostgresKnownHostStore },
    {
      provide: Ssh2Proxy,
      inject: [KnownHostStore],
      useFactory: (knownHosts: KnownHostStore) => new Ssh2Proxy(knownHosts),
    },
    MockSshProxy,
    {
      provide: SSH_PROXY,
      inject: [ConfigService, Ssh2Proxy, MockSshProxy],
      useFactory: (cfg: ConfigService, real: Ssh2Proxy, mock: MockSshProxy) =>
        cfg.get<string>('TERMINAL_SSH_PROXY') === 'real' ? real : mock,
    },
    TerminalGateway,
  ],
})
export class TerminalModule implements OnApplicationBootstrap {
  constructor(
    private readonly gov: GovernanceService,
    private readonly profiles: PostgresProfileStore,
    private readonly credentials: EncryptedCredentialStore,
    private readonly knownHosts: PostgresKnownHostStore,
    private readonly config: ConfigService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    this.gov.registerWrite(
      'terminal.profile.create',
      'terminal.profile.update',
      'terminal.credential.store',
    )

    if (
      this.config.get<string>('TERMINAL_SSH_PROXY') === 'real' &&
      !this.config.get<string>(ALLOWED_TARGETS_ENV)?.trim()
    ) {
      new Logger(TerminalModule.name).warn(
        `${ALLOWED_TARGETS_ENV} is not set: terminal profiles may target any host except loopback, ` +
          'link-local and the unspecified address. Set it to the hostnames/CIDRs users may reach.',
      )
    }

    // Idempotent DDL before seeding, independent of provider hook ordering.
    await this.profiles.onApplicationBootstrap()
    await this.credentials.onApplicationBootstrap()
    await this.knownHosts.onApplicationBootstrap()
  }
}
