import { BadRequestException, Inject, Injectable, Optional } from '@nestjs/common'
import { ConnectorAccess } from '../connector-credentials/connector-access.service'
import { erpnextAuthHeader } from '../connector-credentials/connector-credential'
import { HttpFrappeRestClient } from '../core/connectors/http-frappe-rest-client'
import type { Identity } from '../core/governance/identity'
import type { IntegrationSettings } from '../core/settings/integration-settings'
import { DEFAULT_ERPNEXT_TIME_ZONE, ERPNEXT_TIME_ZONE } from './ticket-time'

// Injection token for the configured ERPNext base URL: a `() => string` getter bound in relay.module over the integration settings.
export const ERPNEXT_BASE_URL = Symbol('ERPNEXT_BASE_URL')

// Injection token for the deployment's own ERPNext credential: a `() => string | null` getter that
// answers the ready-to-send header, or null while none is configured. Bound in relay.module.
export const ERPNEXT_GLOBAL_AUTH = Symbol('ERPNEXT_GLOBAL_AUTH')

// The global key (ERPNEXT_API_KEY + ERPNEXT_API_SECRET) as a header getter. Read at every call, so a
// key rotated on the settings page applies to the next request; null unless both halves are set.
export function globalErpnextAuthHeader(settings: IntegrationSettings): () => string | null {
  return () => {
    const apiKey = settings.get('ERPNEXT_API_KEY')
    const apiSecret = settings.get('ERPNEXT_API_SECRET')
    return apiKey && apiSecret ? erpnextAuthHeader({ apiKey, apiSecret }) : null
  }
}

// The `code` of the refusal for a user who has stored no ERPNext credential. It lets a page tell that
// one cause, which only the user can fix in Settings, from any other 400.
export const ERPNEXT_CREDENTIAL_MISSING_CODE = 'erpnext-credential-missing'

const noGlobalAuth = (): string | null => null

// Builds a real Frappe client bound to the *acting user's* ERPNext credential (resolved server-side),
// or to the deployment's global key when the user has none. A personal credential wins, so ERPNext
// keeps attributing that user's writes to them; under the global key every user acts as its ERPNext
// account. No credential at all or no base URL -> a clean 400; the missing credential carries its
// own code, which the UI turns into "set up your ERPNext access in Settings".
@Injectable()
export class FrappeClientFactory {
  constructor(
    private readonly credentials: ConnectorAccess,
    @Optional() @Inject(ERPNEXT_BASE_URL) private readonly baseUrl: () => string = () => '',
    // The IANA zone the site's naive timestamps (`modified`, `creation`) are in; see ticket-time.ts.
    @Optional()
    @Inject(ERPNEXT_TIME_ZONE)
    readonly timeZone: string = DEFAULT_ERPNEXT_TIME_ZONE,
    @Optional()
    @Inject(ERPNEXT_GLOBAL_AUTH)
    private readonly globalAuth: () => string | null = noGlobalAuth,
  ) {}

  // Whether this deployment names an ERPNext at all; RelayService.sources() reports it.
  get configured(): boolean {
    return this.baseUrl() !== ''
  }

  async forIdentity(identity: Identity): Promise<HttpFrappeRestClient> {
    return (await this.resolve(identity)).client
  }

  // forIdentity plus the personal header the client was built with (null: the deployment key). The
  // credential is read once, so a caller that labels the decision cannot see a different one.
  async resolve(
    identity: Identity,
  ): Promise<{ client: HttpFrappeRestClient; personal: string | null }> {
    const baseUrl = this.baseUrl()
    if (!baseUrl) {
      throw new BadRequestException('ERPNext base URL is not configured (ERPNEXT_BASE_URL)')
    }
    const personal = await this.credentials.erpnextAuthHeader(identity.username)
    if (personal) return { client: new HttpFrappeRestClient(baseUrl, personal), personal }
    // A stored credential that does not work right now (needs a reconnect, issued by another host,
    // its OAuth client refused) is the person's to repair; the global key never stands in for it.
    const global = (await this.credentials.hasStored(identity.username, 'erpnext'))
      ? null
      : this.globalAuth()
    if (!global) {
      throw new BadRequestException({
        statusCode: 400,
        message: 'No ERPNext credential configured: set it in Settings',
        error: 'Bad Request',
        code: ERPNEXT_CREDENTIAL_MISSING_CODE,
      })
    }
    return { client: this.sharedClient(baseUrl, global), personal: null }
  }

  // One client per global key and base URL, handed to everyone: its whoAmI (the service account) is
  // then asked once, not once per comment. A rotated key or a moved base URL builds a new one.
  private shared: { baseUrl: string; authHeader: string; client: HttpFrappeRestClient } | undefined

  private sharedClient(baseUrl: string, authHeader: string): HttpFrappeRestClient {
    if (this.shared?.baseUrl !== baseUrl || this.shared.authHeader !== authHeader) {
      const client = new HttpFrappeRestClient(baseUrl, authHeader, undefined, { shared: true })
      this.shared = { baseUrl, authHeader, client }
    }
    return this.shared.client
  }
}
