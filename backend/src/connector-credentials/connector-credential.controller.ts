import { Body, Controller, Delete, Get, Headers, Param, Put } from '@nestjs/common'
import { AuthService } from '../core/governance/auth.service'
import type { Identity } from '../core/governance/identity'
import { ConnectorCredentialService } from './connector-credential.service'
import { Access } from '../core/governance/access.decorator'

interface PutCredentialBody {
  apiKey: string
  apiSecret: string
}

// Per-user connector credential REST face. Authenticates at the front of the envelope (deny-by-
// default); owner is the resolved principal. The secret is write-only — PUT/GET/DELETE return only
// non-secret status (configured + updatedAt), never apiKey/apiSecret.
@Access('service-checked', 'the credential is keyed on the calling principal')
@Controller('connectors')
export class ConnectorCredentialController {
  constructor(
    private readonly auth: AuthService,
    private readonly credentials: ConnectorCredentialService,
  ) {}

  private identify(authorization?: string): Identity {
    return this.auth.authenticate(AuthService.bearer(authorization))
  }

  @Put(':id/credential')
  put(
    @Param('id') id: string,
    @Body() body: PutCredentialBody,
    @Headers('authorization') authorization?: string,
  ) {
    return this.credentials.store(
      this.identify(authorization),
      id,
      { apiKey: body?.apiKey ?? '', apiSecret: body?.apiSecret ?? '' },
      new Date().toISOString(),
    )
  }

  @Get(':id/credential')
  get(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    return this.credentials.status(this.identify(authorization), id)
  }

  @Delete(':id/credential')
  remove(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    return this.credentials.revoke(this.identify(authorization), id)
  }
}
