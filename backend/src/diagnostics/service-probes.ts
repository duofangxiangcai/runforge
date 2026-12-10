import { BadRequestException } from '@nestjs/common'
import type { ConnectorId } from '../connector-credentials/connector-access.service'
import type { AiProviderView, ConnectionTestResult, GatewayStateView } from '../core/ai-provider'
import { PgVectorKbStore } from '../core/kb/pgvector-kb-store'
import { errorMessage } from '../core/util/error-message'
import type { ReloadableState } from '../core/settings/reloadable'
import type { Identity } from '../core/governance/identity'
import type { IntegrationSettingsService } from '../integration-settings-api/integration-settings.service'
import { ERPNEXT_CREDENTIAL_MISSING_CODE } from '../relay/frappe-client.factory'
import type { DiagnosticCheck, Probe } from './diagnostics.types'

const CONNECTOR_LABEL: Record<ConnectorId, string> = { gitlab: 'GitLab', erpnext: 'ERPNext' }

// Remote bodies ride along in tester errors; keep only the leading status part (never a body).
const statusOnly = (error: string | undefined): string => error?.split(':')[0]?.trim() || 'rejected'
// Fixed phrases only, so no remote body reaches the reason; `fetch failed` is undici's no-connection error.
const PROVIDER_REASON =
  /^(credential rejected \(\d+\)|request forbidden \(\d+\)|HTTP \d+|no answer within \d+ ms|fetch failed)/

function oauthStatus(oauth: { ok: boolean; reason?: string }): DiagnosticCheck['status'] {
  if (oauth.ok) return 'ok'
  if (oauth.reason === 'not-configured') return 'not-configured'
  return oauth.reason === 'unreachable' ? 'warn' : 'fail'
}

// The Admin page's "Test connection", reused: one row per tested credential, plus the OAuth client.
// `configured` lets a group that always yields a result row (ERPNext) report not-configured first.
export function connectorProbe(
  group: ConnectorId,
  run: (g: ConnectorId) => ReturnType<IntegrationSettingsService['runConnectionTest']>,
  configured: () => boolean = () => true,
): Probe {
  const name = CONNECTOR_LABEL[group]
  return {
    id: group,
    category: 'source',
    label: name,
    run: async () => {
      if (!configured()) return { status: 'not-configured', reason: `no ${name} credential is set` }
      const { results, oauth } = await run(group)
      const rows: DiagnosticCheck[] = results.map((r) => ({
        id: `${group}:${r.key}`,
        category: 'source',
        label: `${name} ${r.label ?? r.key}`,
        status: r.ok ? 'ok' : 'fail',
        ...(r.ok ? {} : { reason: statusOnly(r.error) }),
      }))
      if (oauth) {
        const status = oauthStatus(oauth)
        rows.push({
          id: `${group}:oauth`,
          category: 'source',
          label: `${name} OAuth client`,
          status,
          ...(oauth.ok || !oauth.reason ? {} : { reason: oauth.reason }),
        })
      }
      if (rows.length === 0) {
        return { status: 'not-configured', reason: `no ${name} credential is set` }
      }
      return rows
    },
  }
}

export function kbStoreProbe(store: unknown): Probe {
  return {
    id: 'db.kb',
    category: 'database',
    label: 'Knowledge base store',
    run: async () => {
      if (!(store instanceof PgVectorKbStore)) {
        return {
          status: 'not-configured',
          reason: 'the in-memory knowledge base store is in use',
          hint: 'KB_PG_HOST',
        }
      }
      const [version, docs] = await Promise.all([store.indexVersion(), store.liveDocumentCount()])
      return { status: 'ok', reason: `index version ${version}, ${docs} live documents` }
    },
  }
}

// The provider test is a free listing probe (never a completion), so it is safe to run here.
// Each provider is raced against its own deadline (below the runner's), so one slow endpoint
// costs only its own row.
export function providerProbes(
  list: () => Promise<AiProviderView[]>,
  test: (id: string) => Promise<ConnectionTestResult>,
  deadlineMs = 4500,
): Probe {
  return {
    id: 'providers',
    category: 'model',
    label: 'AI providers',
    run: async () => {
      const enabled = (await list()).filter((p) => p.status !== 'disabled')
      if (enabled.length === 0) {
        return [
          {
            id: 'providers',
            category: 'model',
            label: 'AI providers',
            status: 'fail',
            reason: 'no enabled AI provider',
          },
        ]
      }
      return Promise.all(
        enabled.map(async (p): Promise<DiagnosticCheck> => {
          const head = { id: `provider:${p.id}`, category: 'model' as const, label: p.displayName }
          try {
            let timer: NodeJS.Timeout | undefined
            const late = new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error(`timeout after ${deadlineMs} ms`)),
                deadlineMs,
              )
            })
            const r = await Promise.race([test(p.id), late]).finally(() => clearTimeout(timer))
            if (!r.ok) {
              const reason = PROVIDER_REASON.exec(r.error ?? '')?.[0] ?? 'test failed'
              return {
                ...head,
                status: 'fail',
                reason,
                ...(reason.startsWith('request forbidden')
                  ? {
                      hint: 'Region, network policy or key permission; a rejected key answers 401.',
                    }
                  : {}),
              }
            }
            if (r.proved === 'credential accepted') return { ...head, status: 'ok' }
            return { ...head, status: 'warn', reason: 'endpoint reachable, credential not proven' }
          } catch (e) {
            return { ...head, status: 'fail', reason: errorMessage(e) }
          }
        }),
      )
    },
  }
}

export function gatewayProbe(state: () => Promise<GatewayStateView>): Probe {
  return {
    id: 'gateway',
    category: 'model',
    label: 'Model gateway',
    run: async () => {
      const s = await state()
      const problems: string[] = []
      if (s.tokenSecretMissing) problems.push('gateway token secret is missing')
      if (s.blocked.length > 0) {
        problems.push(
          `blocked providers: ${s.blocked.map((b) => `${b.providerId} (${b.reason})`).join(', ')}`,
        )
      }
      if (s.unpricedPaidRoutes.length > 0) {
        problems.push(
          // Several routes (roles) can share one provider model; name each model once.
          `unpriced paid routes: ${[...new Set(s.unpricedPaidRoutes.map((r) => `${r.providerId}:${r.modelId}`))].join(', ')}`,
        )
      }
      return problems.length === 0
        ? { status: 'ok' }
        : { status: 'warn', reason: problems.join('; ') }
    },
  }
}

const OCR_LABEL = 'Open Code Review'

// An unattended ERPNext reader (the ticket sweep, the approval station) acts as a service identity.
// Without a credential for it nothing fails loudly: the sweep skips every pass with one log line.
// `resolve` is FrappeClientFactory.resolve, so this row makes the same decision the reader does.
export function erpnextServiceIdentityProbe(
  identity: Identity,
  effect: string,
  configured: () => boolean,
  resolve: (identity: Identity) => Promise<unknown>,
): Probe {
  return {
    id: `erpnext:identity:${identity.username}`,
    category: 'identity',
    label: `ERPNext credential of ${identity.username}`,
    run: async () => {
      if (!configured()) return { status: 'not-configured', reason: 'ERPNEXT_BASE_URL is not set' }
      try {
        await resolve(identity)
        return { status: 'ok' }
      } catch (err) {
        const code =
          err instanceof BadRequestException
            ? (err.getResponse() as { code?: string }).code
            : undefined
        if (code !== ERPNEXT_CREDENTIAL_MISSING_CODE) throw err
        return {
          status: 'fail',
          reason: `no ERPNext credential for ${identity.username}: ${effect}`,
          hint: `Set ERPNEXT_API_KEY and ERPNEXT_API_SECRET, or store an ERPNext credential for ${identity.username}.`,
        }
      }
    },
  }
}

// Reloadable features that run as a mock or are unavailable; the hint names the settings behind them.
export function featuresProbe(states: () => ReloadableState[]): Probe {
  return {
    id: 'features',
    category: 'config',
    label: 'Reloadable features',
    run: async () => {
      // Open Code Review is off by choice unless selected, and `ocrProbe` owns its row.
      const off = states().filter((s) => s.variant !== 'real' && s.label !== OCR_LABEL)
      if (off.length === 0) return { status: 'ok' }
      return off.map(
        (s): DiagnosticCheck => ({
          id: `feature:${s.label}`,
          category: 'config',
          label: s.label,
          status: 'warn',
          reason: s.reason ?? s.variant,
          hint: s.keys.join(', '),
        }),
      )
    },
  }
}
