import { BadRequestException, Injectable } from '@nestjs/common'
import { GroupRoleStore } from '../auth/group-role.store'
import { ConnectorAccess } from '../connector-credentials/connector-access.service'
import { FrappeStatusError } from '../core/connectors/frappe'
import type { HttpFrappeRestClient } from '../core/connectors/http-frappe-rest-client'
import { AuthAccountStore } from '../core/governance/auth-account.store'
import { GovernanceService } from '../core/governance/governance.service'
import type { Identity } from '../core/governance/identity'
import { ERPNEXT_DOCTYPES_USED, ERPNEXT_DOCTYPES_WRITTEN } from '../relay/erpnext-doctypes'
import {
  ERPNEXT_CREDENTIAL_MISSING_CODE,
  FrappeClientFactory,
} from '../relay/frappe-client.factory'
import type {
  AccessReport,
  DiagnosticCheck,
  DiagnosticCategory,
  Probe,
  ProbeOutcome,
} from './diagnostics.types'
import { PROBE_TIMEOUT_MS, runProbes } from './run-probes'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CONNECT_HINT = 'Connect ERPNext on this page.'
const category: DiagnosticCategory = 'access'
const NOT_CONFIGURED = ['me.erpnext.credential', 'me.erpnext.user']

// A failure as a reason without remote text: the HTTP status, or the error class otherwise.
function failure(err: unknown): string {
  if (err instanceof FrappeStatusError) return `ERPNext ${err.status}`
  return err instanceof Error ? err.name : 'error'
}

// Layer 1: the checks that depend on the caller, always about the caller's own identity.
@Injectable()
export class AccessCheckService {
  constructor(
    private readonly gov: GovernanceService,
    private readonly accounts: AuthAccountStore,
    private readonly groupRoles: GroupRoleStore,
    private readonly credentials: ConnectorAccess,
    private readonly clients: FrappeClientFactory,
  ) {}

  run(identity: Identity): Promise<AccessReport> {
    return this.gov.govern(
      { identity, action: 'diagnostics.me', target: identity.username },
      async () => ({ ranAt: new Date().toISOString(), checks: await this.check(identity) }),
    )
  }

  async check(identity: Identity): Promise<DiagnosticCheck[]> {
    const ctx: { client: HttpFrappeRestClient | null; label: string } = { client: null, label: '' }
    const head: Probe[] = [
      {
        id: 'me.account',
        category,
        label: 'Your account',
        run: () => this.account(identity),
      },
      {
        id: 'me.erpnext',
        category,
        label: 'ERPNext credential',
        run: async () => {
          const r = await this.erpnext(identity)
          ctx.client = r.client
          ctx.label = r.label
          return r.rows
        },
      },
    ]
    const rows = await runProbes(head, [])
    const failed = rows.find((r) => r.id === 'me.erpnext')
    if (failed) return [...rows.filter((r) => r !== failed), ...namedErpnextRows(failed)]
    const c = ctx.client
    if (!c) return rows
    // Sequential on purpose: the client shares the site's rate limiter.
    for (const doctype of ERPNEXT_DOCTYPES_USED) {
      rows.push(
        ...(await runProbes(
          [
            {
              id: `me.erpnext.doctype:${doctype}`,
              category,
              label: `ERPNext ${doctype}`,
              run: () => this.doctype(c, ctx.label, doctype),
            },
          ],
          [],
          PROBE_TIMEOUT_MS,
        )),
      )
    }
    return rows
  }

  private async account(identity: Identity): Promise<ProbeOutcome> {
    const a = await this.accounts.accountOf(identity.username)
    if (!a) return { status: 'warn', reason: 'no account row for you yet' }
    if (a.authSource !== 'sso') return { status: 'ok', reason: 'local account' }
    const mapped = new Set(Object.keys(await this.groupRoles.mapping()))
    const isMapped = (g: string) => mapped.has(g) || mapped.has(`/${g.replace(/^\//, '')}`)
    const unmapped = a.groups.filter((g) => !isMapped(g))
    const base = `SSO, role ${a.role}, last login ${a.lastLoginAt ?? 'never'}`
    if (a.groups.length === 0) {
      return {
        status: 'warn',
        reason: `${base}; no groups as of last login`,
        hint: 'Check the Keycloak groups mapper and sign in again.',
      }
    }
    const ids = unmapped.filter((g) => UUID.test(g.replace(/^\//, '')))
    if (ids.length > 0) {
      return {
        status: 'warn',
        reason: `${base}; unmapped group id: ${ids.join(', ')}`,
        hint: 'Send group names through the Keycloak groups mapper, or map the id.',
      }
    }
    // roleForGroups matches exact paths only: without one mapped group the login falls back to Viewer.
    if (unmapped.length === a.groups.length) {
      return {
        status: 'warn',
        reason: `${base}; none of your groups is mapped to a role: ${unmapped.join(', ')}`,
        hint:
          mapped.size === 0
            ? 'No group is mapped to a workbench role yet: an Admin adds one under Users, Group role mapping.'
            : 'An Admin maps one of these groups to a role under Users, Group role mapping.',
      }
    }
    return {
      status: 'ok',
      reason: unmapped.length ? `${base}; unmapped groups: ${unmapped.join(', ')}` : base,
    }
  }

  // The credential decision of FrappeClientFactory.resolve, read once and labelled, plus whoAmI.
  private async erpnext(identity: Identity): Promise<ErpnextProbe> {
    let client: HttpFrappeRestClient
    let header: string | null
    try {
      ;({ client, personal: header } = await this.clients.resolve(identity))
    } catch (err) {
      return this.erpnextWithoutClient(err, identity)
    }
    const label = credentialLabel(header)
    const { me, user } = await whoAmIOutcome(client, header, label, identity)
    const credential = erpnextRow(
      'me.erpnext.credential',
      'ERPNext credential',
      header
        ? { status: 'ok', reason: `credential: ${label}` }
        : {
            status: 'warn',
            reason: `credential: deployment key; every write is attributed to ${me === undefined ? 'one ERPNext account' : `the service account ${me}`}`,
            hint: CONNECT_HINT,
          },
    )
    return {
      client,
      label,
      rows: [credential, erpnextRow('me.erpnext.user', 'ERPNext user', user)],
    }
  }

  /** `forIdentity` refused: a missing credential is a finding, anything else is not ours. */
  private async erpnextWithoutClient(err: unknown, identity: Identity): Promise<ErpnextProbe> {
    if (!(err instanceof BadRequestException)) throw err
    const code = (err.getResponse() as { code?: string }).code
    if (code !== ERPNEXT_CREDENTIAL_MISSING_CODE) return erpnextOff(err.message, 'none')
    const stored = await this.credentials.hasStored(identity.username, 'erpnext')
    const label = stored ? 'stored but unusable' : 'none'
    const credential = erpnextRow('me.erpnext.credential', 'ERPNext credential', {
      status: 'fail',
      reason: stored
        ? 'credential: stored but unusable (needs a reconnect; the deployment key does not stand in)'
        : 'credential: none (no personal credential and no deployment key)',
      hint: stored ? 'Reconnect ERPNext on this page.' : CONNECT_HINT,
    })
    const user = erpnextRow('me.erpnext.user', 'ERPNext user', {
      status: 'not-configured',
      reason: `no usable credential (${label})`,
    })
    return { client: null, label, rows: [credential, user] }
  }

  private async doctype(
    client: HttpFrappeRestClient,
    label: string,
    doctype: string,
  ): Promise<ProbeOutcome> {
    const via = `credential: ${label}`
    try {
      const docs = await client.listDocs(doctype, {}, ['name'], { limit: 1 })
      if (!ERPNEXT_DOCTYPES_WRITTEN.has(doctype))
        return { status: 'ok', reason: `read ok (${via})` }
      const name = docs[0]?.name
      if (typeof name !== 'string') {
        return { status: 'warn', reason: `read ok; write not checked: no document (${via})` }
      }
      return await writeProbe(client, doctype, name, via)
    } catch (err) {
      const s = err instanceof FrappeStatusError ? err.status : 0
      if (s === 403)
        return { status: 'fail', reason: `ERPNext role missing for ${doctype} (${via})` }
      if (s === 429) return { status: 'warn', reason: `rate limited, retry (${via})` }
      return { status: 'fail', reason: `${failure(err)} (${via})` }
    }
  }
}

interface ErpnextProbe {
  client: HttpFrappeRestClient | null
  label: string
  rows: DiagnosticCheck[]
}

const erpnextRow = (id: string, label: string, o: ProbeOutcome): DiagnosticCheck => ({
  id,
  category,
  label,
  ...o,
})

const erpnextOff = (reason: string, label: string, hint?: string): ErpnextProbe => ({
  client: null,
  label,
  rows: NOT_CONFIGURED.map((id) =>
    erpnextRow(id, id.endsWith('user') ? 'ERPNext user' : 'ERPNext credential', {
      status: 'not-configured',
      reason,
      ...(hint ? { hint } : {}),
    }),
  ),
})

/** A throw or timeout of the whole ERPNext probe, carried by every row it would have named. */
const namedErpnextRows = (failed: DiagnosticCheck): DiagnosticCheck[] => [
  { ...failed, id: 'me.erpnext.credential', label: 'ERPNext credential' },
  { ...failed, id: 'me.erpnext.user', label: 'ERPNext user' },
  ...ERPNEXT_DOCTYPES_USED.map((d) => ({
    ...failed,
    id: `me.erpnext.doctype:${d}`,
    label: `ERPNext ${d}`,
  })),
]

function credentialLabel(header: string | undefined | null): string {
  if (!header) return 'deployment key'
  return header.startsWith('Bearer ') ? 'personal (oauth)' : 'personal (manual)'
}

/** The whoAmI probe: the ERPNext user the credential acts as, compared with the workbench user. */
async function whoAmIOutcome(
  client: HttpFrappeRestClient,
  header: string | undefined | null,
  label: string,
  identity: Identity,
): Promise<{ me: string | undefined; user: ProbeOutcome }> {
  try {
    const me = await client.whoAmI()
    if (!header) {
      return {
        me,
        user: { status: 'ok', reason: `credential: ${label}; acts as service account ${me}` },
      }
    }
    if (me.toLowerCase() !== identity.username.toLowerCase()) {
      const reason = `credential: ${label}; ERPNext user ${me} differs from workbench user ${identity.username}`
      return { me, user: { status: 'warn', reason } }
    }
    return { me, user: { status: 'ok', reason: `credential: ${label}; ERPNext user ${me}` } }
  } catch (err) {
    return {
      me: undefined,
      user: { status: 'fail', reason: `credential: ${label}; ${failure(err)}` },
    }
  }
}

/** Can the credential write this doctype? A 403 is a missing role, 404/417 an unavailable check. */
async function writeProbe(
  client: HttpFrappeRestClient,
  doctype: string,
  name: string,
  via: string,
): Promise<ProbeOutcome> {
  try {
    const write = await client.hasPermission(doctype, name, 'write')
    return write
      ? { status: 'ok', reason: `read and write ok (${via})` }
      : { status: 'fail', reason: `ERPNext role missing write on ${doctype} (${via})` }
  } catch (err) {
    const s = err instanceof FrappeStatusError ? err.status : 0
    if (s === 403) {
      return { status: 'fail', reason: `ERPNext role missing write on ${doctype} (${via})` }
    }
    if (s === 404 || s === 417) {
      return {
        status: 'warn',
        reason: `read ok; write not checked: has_permission unavailable (${via})`,
      }
    }
    throw err
  }
}
