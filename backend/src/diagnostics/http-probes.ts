import { confluenceAuthHeader } from '../connector-credentials/connector-credential'
import { oidcConfigProblems } from '../auth/oidc/oidc.config'
import { stripTrailingSlashes } from '../core/util/trailing-slash'
import { readJiraConfig } from '../relay/jira/jira-config'
import { JiraHttpError } from '../relay/jira/jira-rest-client'
import type { Probe, ProbeOutcome } from './diagnostics.types'

// Reachability probes. Read-only GETs; a reason carries a status code or a fixed phrase, never a
// remote response body.

export type FetchFn = typeof fetch

const RERANK_OFF = new Set(['false', '0', 'off', 'no']) // same rule as buildReranker (kb.module.ts)

const base = (v: string | undefined): string => stripTrailingSlashes((v ?? '').trim())

function get(fetchFn: FetchFn, url: string, signal: AbortSignal, headers?: Record<string, string>) {
  return fetchFn(url, { method: 'GET', headers, signal })
}

// A JSON parse error quotes the start of the body, so a bad parse becomes null instead.
const json = (res: Response): Promise<unknown> => res.json().catch(() => null)

const down = (e: unknown): ProbeOutcome => ({
  status: 'fail',
  reason: e instanceof Error ? e.message : 'request failed',
})

export function oidcProbe(env: NodeJS.ProcessEnv, fetchFn: FetchFn = fetch): Probe {
  return {
    id: 'oidc',
    category: 'identity',
    label: 'OIDC provider',
    run: async (signal): Promise<ProbeOutcome> => {
      if (env.OIDC_ENABLED !== 'true') return { status: 'not-configured', reason: 'OIDC is off' }
      const problems = oidcConfigProblems(env)
      if (problems.length > 0) return { status: 'fail', reason: problems.join('; ') }
      const issuer = base(env.OIDC_ISSUER_URL)
      try {
        const res = await get(fetchFn, `${issuer}/.well-known/openid-configuration`, signal)
        if (!res.ok) return { status: 'fail', reason: `discovery returned ${res.status}` }
        const doc = (await json(res)) as { issuer?: unknown } | null
        if (!doc) return { status: 'fail', reason: 'discovery did not return JSON' }
        if (typeof doc.issuer !== 'string' || base(doc.issuer) !== issuer) {
          return {
            status: 'fail',
            reason: 'discovery issuer does not match OIDC_ISSUER_URL',
            hint: 'Set OIDC_ISSUER_URL to the issuer the provider advertises.',
          }
        }
        return { status: 'ok', reason: 'discovery reachable; client secret not verified' }
      } catch (e) {
        return down(e)
      }
    },
  }
}

function healthProbe(
  id: string,
  label: string,
  category: 'model' | 'observability',
  baseUrl: string,
  fetchFn: FetchFn,
  withInfo: boolean,
): Probe {
  return {
    id,
    category,
    label,
    run: async (signal): Promise<ProbeOutcome> => {
      try {
        const res = await get(fetchFn, `${baseUrl}/health`, signal)
        if (!res.ok) return { status: 'fail', reason: `/health returned ${res.status}` }
        if (!withInfo) return { status: 'ok' }
        const info = await get(fetchFn, `${baseUrl}/info`, signal)
        if (!info.ok) return { status: 'warn', reason: `/info returned ${info.status}` }
        const body = (await json(info)) as { model_id?: unknown } | null
        if (!body) return { status: 'warn', reason: '/info did not return JSON' }
        const model = typeof body.model_id === 'string' ? body.model_id : undefined
        return { status: 'ok', reason: model ? `model ${model}` : undefined }
      } catch (e) {
        return down(e)
      }
    },
  }
}

export function teiProbes(env: NodeJS.ProcessEnv, fetchFn: FetchFn = fetch): Probe[] {
  const probes: Probe[] = []
  const embedder = base(env.KB_EMBEDDER_URL)
  if (embedder) {
    probes.push(healthProbe('tei.embedder', 'TEI embedder', 'model', embedder, fetchFn, true))
  } else {
    probes.push({
      id: 'tei.embedder',
      category: 'model',
      label: 'TEI embedder',
      run: async () => ({
        status: 'not-configured',
        reason: 'KB_EMBEDDER_URL is not set',
        hint: 'KB runs on the mock embedder',
      }),
    })
  }
  const reranker = base(env.KB_RERANKER_URL)
  const flag = (env.KB_RERANK_ENABLED ?? '').trim().toLowerCase()
  if (reranker && !RERANK_OFF.has(flag)) {
    probes.push(healthProbe('tei.reranker', 'TEI reranker', 'model', reranker, fetchFn, false))
  } else {
    probes.push({
      id: 'tei.reranker',
      category: 'model',
      label: 'TEI reranker',
      run: async () => ({
        status: 'not-configured',
        reason: 'KB_RERANKER_URL unset or KB_RERANK_ENABLED off',
      }),
    })
  }
  return probes
}

// Enablement mirrors readLoggingConfig (logging.config.ts) without its process.env reads.
export function victoriaLogsProbe(env: NodeJS.ProcessEnv, fetchFn: FetchFn = fetch): Probe {
  const url = base(env.LOG_VICTORIALOGS_URL)
  if (env.LOG_SYSTEM_ENABLED !== 'true' || !url) {
    return {
      id: 'victorialogs',
      category: 'observability',
      label: 'VictoriaLogs',
      run: async () => ({ status: 'not-configured', reason: 'log system is off' }),
    }
  }
  return healthProbe('victorialogs', 'VictoriaLogs', 'observability', url, fetchFn, false)
}

export function confluenceProbe(env: NodeJS.ProcessEnv, fetchFn: FetchFn = fetch): Probe {
  return {
    id: 'confluence',
    category: 'source',
    label: 'Confluence',
    run: async (signal): Promise<ProbeOutcome> => {
      const baseUrl = base(env.KB_CONFLUENCE_BASE_URL)
      const token = env.KB_CONFLUENCE_TOKEN
      if (!baseUrl || !token) {
        return { status: 'not-configured', reason: 'KB_CONFLUENCE_BASE_URL or token is not set' }
      }
      try {
        const res = await get(fetchFn, `${baseUrl}/wiki/rest/api/space?limit=1`, signal, {
          Authorization: confluenceAuthHeader(token),
        })
        if (res.ok) return { status: 'ok' }
        const rejected = res.status === 401 || res.status === 403
        return {
          status: 'fail',
          reason: rejected ? `token rejected (${res.status})` : `Confluence returned ${res.status}`,
        }
      } catch (e) {
        return down(e)
      }
    },
  }
}

export function jiraProbe(
  settingsEnv: NodeJS.ProcessEnv,
  myself: (() => Promise<string>) | null,
  fetchFn: FetchFn = fetch,
): Probe {
  return {
    id: 'jira',
    category: 'source',
    label: 'Jira',
    run: async (signal): Promise<ProbeOutcome> => {
      let cfg
      try {
        cfg = readJiraConfig(settingsEnv)
      } catch (e) {
        return down(e)
      }
      if (!cfg) return { status: 'not-configured', reason: 'JIRA_BASE_URL or project keys not set' }
      try {
        await get(fetchFn, `${cfg.baseUrl}/status`, signal) // any HTTP answer = reachable
      } catch (e) {
        return down(e)
      }
      if (!myself) {
        return {
          status: 'warn',
          reason: 'reachable; no usable Jira token is stored for you, so no credential was proved',
          hint: 'Store your Jira token in Settings.',
        }
      }
      try {
        return { status: 'ok', reason: `authenticated as ${await myself()}` }
      } catch (e) {
        // JiraHttpError carries a body fragment; keep the status only.
        return {
          status: 'fail',
          reason: e instanceof JiraHttpError ? `/myself returned ${e.status}` : 'request failed',
        }
      }
    },
  }
}
