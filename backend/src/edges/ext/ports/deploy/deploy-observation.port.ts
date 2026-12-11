import { stripTrailingSlashes } from '../../../../core/util/trailing-slash'
import { registerSecret } from '../mask'
import { ABSENT, ABSENT_RESPONSE, failedRead, read, spec } from '../port-support'
import {
  ExtPortError,
  type CallContext,
  type OutboundWrapper,
  type PortRead,
  type RawResponse,
} from '../types'
import { mapArgoCdApplication, type ArgoCdApplication } from './argocd-deploy.mapper'

// DeployObservationPort (EXT §2.3) over Argo CD. Read only: nothing here syncs, merges or approves
// (auto-sync is off on purpose; a sync is a human action). `app` is the Argo CD Application name;
// `env` is carried on the facts as the caller's environment label.

export interface DeploymentFacts {
  env: string
  app: string
  id: string // Argo history id (numeric, increasing)
  commit: string
  result: 'success' | 'failed'
}

export interface ProbeFacts {
  env: string
  app: string
  health: string // Healthy | Progressing | Degraded | Missing | Unknown | Suspended
  sync: string // Synced | OutOfSync | Unknown
  operationPhase: string | null
  revision: string | null
}

export interface LadderFacts {
  app: string
  automated: boolean // spec.syncPolicy.automated present
  source: string
}

export interface DeployObservationPort {
  readDeployments(env: string, app: string, ctx: CallContext): Promise<PortRead<DeploymentFacts[]>>
  readProbe(env: string, app: string, ctx: CallContext): Promise<PortRead<ProbeFacts>>
  readLadder(app: string, ctx: CallContext): Promise<PortRead<LadderFacts>>
}

export const DEPLOY_OBSERVATION_PORT = Symbol('DEPLOY_OBSERVATION_PORT')

export interface ArgoCdConfig {
  baseUrl: string
  token: string
}

export function readArgoCdConfig(env: Record<string, string | undefined>): ArgoCdConfig | null {
  const baseUrl = stripTrailingSlashes(env.EXT_ARGOCD_BASE_URL ?? env.WORKFLOW_ARGOCD_BASE_URL)
  const token = (env.EXT_ARGOCD_TOKEN ?? env.WORKFLOW_ARGOCD_TOKEN)?.trim()
  return baseUrl && token ? { baseUrl, token } : null
}

interface ArgoApp extends ArgoCdApplication {
  spec?: { syncPolicy?: { automated?: unknown } }
  status?: ArgoCdApplication['status'] & {
    health?: { status?: string }
    sync?: { status?: string; revision?: string }
  }
}

export class ArgoCdDeployObservation implements DeployObservationPort {
  constructor(
    private readonly cfg: ArgoCdConfig | null,
    private readonly w: OutboundWrapper,
    private readonly fetchFn: typeof fetch = fetch,
  ) {
    if (cfg) registerSecret(cfg.token)
  }

  readDeployments(
    env: string,
    app: string,
    ctx: CallContext,
  ): Promise<PortRead<DeploymentFacts[]>> {
    return this.withApp('readDeployments', app, ctx, (a) =>
      mapArgoCdApplication(a).map((d) => ({
        env,
        app,
        id: d.buildId,
        commit: d.sha,
        result: d.result,
      })),
    )
  }

  readProbe(env: string, app: string, ctx: CallContext): Promise<PortRead<ProbeFacts>> {
    return this.withApp('readProbe', app, ctx, (a) => ({
      env,
      app,
      health: a.status?.health?.status ?? 'Unknown',
      sync: a.status?.sync?.status ?? 'Unknown',
      operationPhase: a.status?.operationState?.phase ?? null,
      revision: a.status?.sync?.revision ?? null,
    }))
  }

  readLadder(app: string, ctx: CallContext): Promise<PortRead<LadderFacts>> {
    return this.withApp('readLadder', app, ctx, (a) => ({
      app,
      automated: !!a.spec?.syncPolicy?.automated,
      source: `argocd:applications/${app}`,
    }))
  }

  private withApp<T>(
    op: string,
    app: string,
    ctx: CallContext,
    f: (a: ArgoApp) => T,
  ): Promise<PortRead<T>> {
    const cfg = this.cfg
    if (!cfg)
      return Promise.resolve(
        failedRead('deploy', op, 'core/plugin-host:port-unconfigured', 'Argo CD is not configured'),
      )
    return read(
      this.w,
      spec(
        'deploy',
        op,
        'read',
        async (signal): Promise<RawResponse<T | typeof ABSENT>> => {
          const res = await this.fetchFn(
            `${cfg.baseUrl}/api/v1/applications/${encodeURIComponent(app)}`,
            {
              headers: { Authorization: `Bearer ${cfg.token}` },
              redirect: 'manual',
              signal,
            },
          )
          const text = await res.text()
          if (res.status === 404) return ABSENT_RESPONSE
          if (!res.ok) {
            const ra = res.headers.get('retry-after')
            return {
              ok: false,
              status: res.status,
              error: text.slice(0, 300),
              ...(ra && /^\d+$/.test(ra) ? { retryAfterS: Number(ra) } : {}),
            }
          }
          let app0: ArgoApp
          try {
            app0 = JSON.parse(text) as ArgoApp
          } catch {
            throw new ExtPortError(
              'core/external:malformed',
              `Argo CD answered non-JSON for ${app}`,
            )
          }
          return { ok: true, value: f(app0) }
        },
        `${op}:${app}`,
      ),
      ctx,
    )
  }
}
