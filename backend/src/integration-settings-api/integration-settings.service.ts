import { userRef } from '../core/logging/user-ref'
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common'
import type { ConnectorId } from '../connector-credentials/connector-access.service'
import { ConnectorOAuthService } from '../connector-credentials/oauth/connector-oauth.service'
import { oauthRedirectUri } from '../connector-credentials/oauth/oauth-providers'
import type { Identity } from '../core/governance/identity'
import { GovernanceService } from '../core/governance/governance.service'
import { IntegrationSettings, joinOrigins } from '../core/settings/integration-settings'
import type {
  SettingChange,
  SettingSource,
  UnrestoredReason,
} from '../core/settings/integration-settings'
import {
  CATALOGUE,
  SETTING_KEYS,
  isSettingKey,
  maskUserinfo,
  type SettingGroup,
  type SettingKey,
} from '../core/settings/integration-settings.catalogue'
import {
  IntegrationSettingsStore,
  type DecideWrite,
  type SettingBinding,
} from '../core/settings/integration-settings.store'
import { reloadableStates, type Variant } from '../core/settings/reloadable'
import { errorMessage } from '../core/util/error-message'
import {
  ConnectionTester,
  OAUTH_CLIENT_PROBE,
  type LookupItem,
  type LookupKind,
  type OAuthClientProbe,
  type OAuthTestResult,
  type TestResult,
} from './connection-tester'

export interface SettingView {
  key: SettingKey
  group: SettingGroup
  label: string
  secret: boolean
  source: SettingSource
  value?: string
  configured: boolean
  updatedAt?: string
  updatedBy?: string
  /** A stored secret that could not be opened: the key answers "unset" until re-entered or reset. */
  unrestored?: UnrestoredReason
  /**
   * Secrets sent to a host: the origin(s) they are bound to (comma-separated when a secret goes to
   * more than one host), and whether they now go to one they are not bound to.
   */
  boundTo?: string
  staleOrigin?: boolean
  /** This process has not applied the key's latest change yet (its re-read failed; it retries). */
  pending?: true
}
// A secret a base URL change would send to another host than the one it is bound to.
interface MovedToken {
  key: SettingKey
  label: string
  origin: string
}
export interface GroupView {
  id: SettingGroup
  settings: SettingView[]
  features: { label: string; variant: Variant; reason?: string }[]
  // '' for a group without an OAuth connector (the ticket sources, the advisors).
  oauthRedirectUri: string
}

const GROUPS: SettingGroup[] = ['gitlab', 'erpnext', 'tickets', 'agents']
// The groups with an OAuth connector and a connection test of their own (the ticket sources and the
// advisors' switches have neither).
export const isConnectorGroup = (g: SettingGroup): g is ConnectorId =>
  g === 'gitlab' || g === 'erpnext'
// The keys a binding depends on: every bound secret and every key naming one of its destinations.
const BINDING_KEYS = new Set<string>(
  SETTING_KEYS.flatMap((k) => {
    const by = CATALOGUE[k].boundBy
    return by ? [k, ...by.flat()] : []
  }),
)
const OAUTH_LABEL: Record<ConnectorId, string> = {
  gitlab: 'GitLab OAuth client',
  erpnext: 'ERPNext OAuth client',
}

// `<origin of the OIDC redirect URI>/api/connectors/oauth/<group>/callback`, or '' without OIDC.
function redirectUri(group: SettingGroup): string {
  return (isConnectorGroup(group) && oauthRedirectUri(process.env, group)) || ''
}

@Injectable()
export class IntegrationSettingsService implements OnModuleInit {
  private readonly tester: ConnectionTester
  private readonly log = new Logger('IntegrationSettings')

  constructor(
    private readonly settings: IntegrationSettings,
    private readonly store: IntegrationSettingsStore,
    private readonly gov: GovernanceService,
    @Optional() @Inject(OAUTH_CLIENT_PROBE) oauthProbe?: OAuthClientProbe,
    @Optional() private readonly oauth?: ConnectorOAuthService,
  ) {
    this.tester = new ConnectionTester(
      settings,
      fetch,
      oauthProbe,
      (c) => redirectUri(c) || undefined,
    )
  }

  onModuleInit(): void {
    // Reset deletes a row, so it cannot be a bounded write (governance refuses destructive actions).
    this.gov.registerWrite('integration.setting.write')
  }

  key(raw: string): SettingKey {
    if (!isSettingKey(raw)) throw new NotFoundException('Unknown setting')
    return raw
  }

  view(key: SettingKey): SettingView {
    const spec = CATALOGUE[key]
    const value = this.settings.get(key)
    const unrestored = this.settings.unrestoredReason(key)
    const boundTo = this.settings.boundTo(key)
    const presented = this.settings.presentedTo(key)
    return {
      key,
      group: spec.group,
      label: spec.label,
      secret: spec.secret,
      source: this.settings.source(key),
      // An environment value can still carry credentials in a URL; they are never shown.
      ...(spec.secret || value === undefined ? {} : { value: maskUserinfo(value) }),
      configured: value !== undefined,
      ...this.settings.meta(key),
      ...(unrestored ? { unrestored } : {}),
      ...(this.store.behind().includes(key) ? { pending: true as const } : {}),
      ...(spec.boundBy
        ? {
            ...(boundTo ? { boundTo: boundTo.join(', ') } : {}),
            staleOrigin:
              value !== undefined && !!boundTo && presented.some((o) => !boundTo.includes(o)),
          }
        : {}),
    }
  }

  // What `key` taking the effective value `after` does, in `s`, to every configured secret sent to
  // a host. `moved`: it would be sent to an origin it is not bound to, so the Admin confirms first
  // (409). `rebind`: the binding to record, for those and for a secret sent somewhere for the first
  // time (bound to nothing yet, so there is nothing to move it away from). A saved secret records
  // its own binding on its row; a reset one falls back to its environment value and binding.
  private bindingsAfter(
    s: IntegrationSettings,
    key: SettingKey,
    after: string | undefined,
    reset: boolean,
  ): { moved: MovedToken[]; rebind: SettingBinding[] } {
    const change = { key, value: after }
    const moved: MovedToken[] = []
    const rebind: SettingBinding[] = []
    for (const k of SETTING_KEYS) {
      const binding = bindingOf(s, k, change, reset)
      if (!binding) continue
      const { origin } = binding
      if (binding.moved) moved.push({ key: k, label: CATALOGUE[k].label, origin })
      rebind.push({ key: k, origin })
    }
    return { moved, rebind }
  }

  // Decided by the store under its write lock, on every row the database holds then: a 409 unless
  // the Admin confirmed exactly the setting keys this write moves to another host (the list the
  // 409 answers); otherwise the bindings to record with the write.
  private decide(
    key: SettingKey,
    after: string | undefined,
    confirmed: readonly string[] | undefined,
    reset = false,
  ): DecideWrite {
    return (current) => {
      const s = this.settings.detached(current)
      const { moved, rebind } = this.bindingsAfter(s, key, after, reset)
      const keys = moved.map((m) => m.key)
      const same =
        confirmed !== undefined &&
        new Set(confirmed).size === keys.length &&
        keys.every((k) => confirmed.includes(k))
      if (moved.length > 0 && !same) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          message:
            `Changing ${key} sends ${moved.length} token(s) to another host than the one they ` +
            'were issued for. Repeat with confirmTokens set to these settingKeys to rebind them.',
          keys: moved.map((m) => m.label),
          settingKeys: keys,
        })
      }
      const presented = !reset && CATALOGUE[key].boundBy && after ? s.presentedTo(key) : []
      return {
        rebind,
        ...(presented.length > 0 ? { boundOrigin: joinOrigins(presented) } : {}),
      }
    }
  }

  // A write that touches a binding waits until this process has applied every change it was told
  // of, so the page an Admin confirmed from is never older than the database by a failed re-read.
  private requireCaughtUp(key: SettingKey): void {
    if (BINDING_KEYS.has(key) && this.store.behind().some((k) => BINDING_KEYS.has(k)))
      throw new ServiceUnavailableException(
        'Settings are being re-read after a failed reload; try again in a moment.',
      )
  }

  // The database is the one apply path: re-read what was written, for every key it touched. The
  // write has committed, so a failed re-read is no error: the store retries it, and the view says
  // `pending` until it is applied.
  private async reload(keys: SettingKey[]): Promise<void> {
    for (const k of keys) await this.store.reload(this.settings, k)
  }

  // Validator messages may quote the value: never a credential in a URL, never a secret seen.
  private redact(message: string): string {
    return this.settings
      .seenSecrets()
      .reduce((m, secret) => m.split(secret).join('***'), maskUserinfo(message))
  }

  async list(): Promise<{ groups: GroupView[] }> {
    const states = reloadableStates(this.settings)
    // The rejected-client flag is shared state (ConnectorOAuthService), read once per group.
    const rejected = await Promise.all(
      GROUPS.map(async (id) => (isConnectorGroup(id) ? this.oauth?.clientRejected(id) : false)),
    )
    return {
      groups: GROUPS.map((id, i) => ({
        id,
        settings: SETTING_KEYS.filter((k) => CATALOGUE[k].group === id).map((k) => this.view(k)),
        features: [
          ...states
            .filter((s) => s.keys.some((k) => CATALOGUE[k].group === id))
            .map(({ label, variant, reason }) => ({
              label,
              variant,
              ...(reason === undefined ? {} : { reason }),
            })),
          // The system answered invalid_client under the settings in effect now: every person's
          // grant goes without a credential until the client id or secret is fixed.
          ...(rejected[i] && isConnectorGroup(id)
            ? [
                {
                  label: OAUTH_LABEL[id],
                  variant: 'unavailable' as const,
                  reason: 'the system rejected the OAuth client; check its client ID and secret',
                },
              ]
            : []),
        ],
        oauthRedirectUri: redirectUri(id),
      })),
    }
  }

  save(
    identity: Identity,
    key: SettingKey,
    raw: string,
    confirmTokens?: readonly string[],
  ): Promise<SettingView> {
    const value = raw.trim()
    let rebind: SettingBinding[] = []
    return this.gov.govern(
      {
        identity,
        action: 'integration.setting.write',
        target: key,
        write: true,
        okDetail: () => reboundDetail(rebind),
      },
      async () => {
        const spec = CATALOGUE[key]
        // The page pre-fills the masked GET value; a masked or credential-carrying value is never
        // stored. The mask is a fixed point of maskUserinfo, so the '***@' marker is checked too.
        // Checked before any validator, whose message could quote the value.
        if (!spec.secret && (maskUserinfo(value) !== value || value.includes('***@')))
          throw new BadRequestException(`${key} must not carry credentials in the URL`)
        // '' is the explicit unset; the validators reject it, so they only see real values.
        const problem = value === '' ? undefined : spec.validate?.(value)
        if (problem) throw new BadRequestException(this.redact(problem))
        this.requireCaughtUp(key)
        ;({ rebind } = await this.store.save(
          { key, value, updatedAt: new Date().toISOString(), updatedBy: identity.username },
          this.decide(key, value || undefined, confirmTokens),
        ))
        await this.reload([key, ...rebind.map((b) => b.key)])
        this.log.log(
          { userRef: userRef(identity.username) },
          `Setting ${key} saved on the page${rebindNote(rebind)}`,
        )
        return this.view(key)
      },
    )
  }

  reset(
    identity: Identity,
    key: SettingKey,
    confirmTokens?: readonly string[],
  ): Promise<SettingView> {
    let rebind: SettingBinding[] = []
    return this.gov.govern(
      {
        identity,
        action: 'integration.setting.reset',
        target: key,
        okDetail: () => reboundDetail(rebind),
      },
      async () => {
        this.requireCaughtUp(key)
        ;({ rebind } = await this.store.remove(
          key,
          this.decide(key, this.settings.envValue(key), confirmTokens, true),
          identity.username,
        ))
        await this.reload([key, ...rebind.map((b) => b.key)])
        this.log.log(
          { userRef: userRef(identity.username) },
          `Setting ${key} reset to the environment${rebindNote(rebind)}`,
        )
        return this.view(key)
      },
    )
  }

  test(
    identity: Identity,
    group: ConnectorId,
  ): Promise<{ results: TestResult[]; oauth?: OAuthTestResult }> {
    return this.gov.govern({ identity, action: 'integration.setting.test', target: group }, () =>
      this.runConnectionTest(group),
    )
  }

  // The probe itself, without governance: the diagnostics run reuses it under its own audit entry.
  async runConnectionTest(
    group: ConnectorId,
  ): Promise<{ results: TestResult[]; oauth?: OAuthTestResult }> {
    const out = await this.tester.test(group)
    const probe = out.oauth
    // A green probe clears the shared rejected-client flag, a rejection raises it; an
    // unreachable provider says nothing about the client. A failed note never fails the test.
    if (this.oauth && probe && (probe.ok || probe.reason === 'client-rejected')) {
      try {
        await this.oauth.noteClientProbe(group, probe.ok)
      } catch (e) {
        this.log.warn(`Recording the ${group} OAuth client probe failed: ${errorMessage(e)}`)
      }
    }
    return out
  }

  lookup(
    identity: Identity,
    kind: LookupKind,
    search: string,
    project?: string,
  ): Promise<{ items: LookupItem[] }> {
    return this.gov.govern(
      { identity, action: 'integration.setting.lookup', target: kind },
      async () => ({
        items: await this.tester.lookup(kind, search, project),
      }),
    )
  }
}

// What `change` does to setting `k`'s secret: null when it is not sent anywhere new; otherwise the
// origin to bind it to, and whether that moves it away from the host it is bound to now.
function bindingOf(
  s: IntegrationSettings,
  k: SettingKey,
  change: SettingChange,
  reset: boolean,
): { origin: string; moved: boolean } | null {
  const { key, value: after } = change
  if (!CATALOGUE[k].boundBy || (k === key && !reset)) return null
  if ((k === key ? after : s.get(k)) === undefined) return null
  const to = s.presentedTo(k, change)
  if (to.length === 0) return null
  const origin = joinOrigins(to)
  if (k !== key && origin === joinOrigins(s.presentedTo(k))) return null
  const bound = k === key ? s.envBoundTo(k) : s.boundTo(k)
  if (bound && to.every((o) => bound.includes(o))) return null
  return { origin, moved: Boolean(bound) }
}

// The audit ok row of a write that rebound tokens names them (keys only).
const reboundDetail = (rebind: SettingBinding[]): Record<string, unknown> | undefined =>
  rebind.length ? { rebound: rebind.map((b) => b.key) } : undefined

const rebindNote = (rebind: SettingBinding[]): string =>
  rebind.length ? `; rebound ${rebind.map((b) => `${b.key} to ${b.origin}`).join(', ')}` : ''
