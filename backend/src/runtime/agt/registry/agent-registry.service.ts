import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { Inject, Injectable, Logger, Optional, type OnModuleInit } from '@nestjs/common'
import type { Pool } from 'pg'
import { PG_POOL } from '../../../core/db/database.module'
import { errorMessage } from '../../../core/util/error-message'
import type {
  AdmitRequest,
  AdmitResult,
  AgentRegistry,
  AgentRow,
  ResolveResult,
} from '../agt.types'
import { backendEndpoint, type CapConfig } from '../../cap/cap.config'
import { CAP_CONFIG } from '../../cap/cap.module'
import { adapterFor } from '../cli/adapters'
import {
  AGT_ALERT_PORT,
  MODEL_ROUTE_PORT,
  type AgtAlertPort,
  type ModelRoutePort,
} from '../model-route.port'
import { decide, type AdmitDeps, type Decision } from './admit'
import { fingerprintOf, versionOf } from './fingerprint'
import { dnsResolver, type HostResolver } from './guardrail'
import { readRegistryFile, resolveSource, type RegistryContent } from './registry-file'

export const AGT_REGISTRY_PATH_ENV = 'AGT_REGISTRY_PATH'
const PURPOSE_CACHE_MS = 60_000
const DEFAULT_CONTEXT_TOKENS = 200_000

/** `backend/agents/registry.yaml`: committed with the code, so the image carries it (immutable per deployment). */
export const defaultRegistryPath = (): string => resolve(process.cwd(), 'agents/registry.yaml')

@Injectable()
export class AgentRegistryService implements AgentRegistry, OnModuleInit {
  private readonly log = new Logger(AgentRegistryService.name)
  private content: RegistryContent | null = null
  private purposeCache: { at: number; names: Set<string> } | null = null
  private readonly route: ModelRoutePort

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool | null,
    @Optional() @Inject(MODEL_ROUTE_PORT) route?: ModelRoutePort,
    @Optional() @Inject(AGT_ALERT_PORT) private readonly alerts?: AgtAlertPort,
    // Test seams.
    @Optional()
    private readonly registryPath: string = process.env[AGT_REGISTRY_PATH_ENV]?.trim() ||
      defaultRegistryPath(),
    @Optional() private readonly resolveHost: HostResolver = dnsResolver,
    // The backend address is CAP's (CAP_BACKEND_BASE_URL): it replaces the host/port of registry.yaml's
    // `backend` platformEgress entry, so the egress a guardrail opens is the URL Pods are given.
    @Optional() @Inject(CAP_CONFIG) private readonly cap?: Pick<CapConfig, 'runner'>,
  ) {
    if (!route) throw new Error('AGT needs a ModelRoutePort (MGW)')
    this.route = route
  }

  async onModuleInit(): Promise<void> {
    this.load()
    if (!this.content) return
    for (const l of this.content.rows.values()) {
      if (l.invalid === undefined) continue
      this.log.warn(`registry row "${l.id}" is invalid: ${l.invalid}`)
      void Promise.resolve(
        this.alerts?.raise('registry', 'agent-registry-invalid', {
          agentId: l.id,
          error: l.invalid,
        }),
      ).catch((e) => this.log.warn(`alert failed: ${errorMessage(e)}`))
    }
  }

  private load(): void {
    try {
      const content = readRegistryFile(this.registryPath, dirname(dirname(this.registryPath)))
      if (this.cap) {
        const at = backendEndpoint(this.cap)
        content.platformEgress = content.platformEgress.map((e) =>
          e.name === 'backend' ? { ...e, ...at } : e,
        )
      }
      this.content = content
    } catch (err) {
      this.content = null
      this.log.error(`agent registry unreadable (${this.registryPath}): ${errorMessage(err)}`)
    }
  }

  /** The row for an id (valid rows only), read-only. */
  row(agentId: string): AgentRow | undefined {
    return this.content?.rows.get(agentId)?.row
  }

  private async purposes(): Promise<ReadonlySet<string>> {
    const now = Date.now()
    if (!this.purposeCache || now - this.purposeCache.at > PURPOSE_CACHE_MS) {
      const list = await this.route.listPurposes()
      this.purposeCache = { at: now, names: new Set(list.map((p) => p.name)) }
    }
    return this.purposeCache.names
  }

  private deps(): AdmitDeps {
    return {
      content: this.content,
      route: this.route,
      purposes: () => this.purposes(),
      resolveHost: this.resolveHost,
      adapter: adapterFor,
    }
  }

  async admit(req: AdmitRequest): Promise<AdmitResult> {
    // readRow: a failed read is retried once (registryReadRetry), then refused.
    if (this.content === null) this.load()
    const d: Decision = await decide(req, this.deps())
    const auditId = await this.audit(req, d)
    if (d.status === 'refused') {
      return {
        status: 'refused',
        reason: d.reason,
        detail: d.detail,
        auditId,
        ...(d.owner ? { owner: d.owner } : {}),
      }
    }
    return {
      status: d.status,
      agentId: d.row.id,
      version: d.version,
      fingerprint: d.fingerprint,
      model: d.model,
      ...(d.innerReviewerModel === undefined ? {} : { innerReviewerModel: d.innerReviewerModel }),
      purpose: d.purpose,
      ...(d.guardrail ? { guardrail: d.guardrail } : {}),
      ...(d.launch ? { launch: d.launch } : {}),
      auditId,
    }
  }

  // Every admission path ends in one audit row, its own short transaction. Without a database
  // (composed specs) the id is still returned so callers see one shape.
  private async audit(req: AdmitRequest, d: Decision): Promise<string> {
    const id = randomUUID()
    if (!this.pool) return id
    await this.pool.query(
      `insert into admission_audit (id, agent_id, version, status, reason, detail, exemption, run_id, entry_key, attempt_id, usage)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        id,
        req.agentId,
        d.status === 'refused' ? null : d.version,
        d.status,
        d.status === 'refused' ? d.reason : null,
        d.status === 'refused' ? d.detail : '',
        d.status === 'refused' ? null : (d.exemption ?? null),
        req.correlation.runId ?? null,
        req.correlation.entryKey ?? null,
        req.correlation.attemptId ?? null,
        req.usage,
      ],
    )
    return id
  }

  private versionOfRow(row: AgentRow, content: RegistryContent) {
    const cli = row.cli[0]
    const m = row.tuning
      ? content.tierTable.find((t) => t.tier === row.tuning!.modelTier && t.cli === cli)?.model
      : undefined
    const im = row.tuning?.innerReviewerTier
      ? content.tierTable.find((t) => t.tier === row.tuning!.innerReviewerTier && t.cli === cli)
          ?.model
      : undefined
    return versionOf(
      fingerprintOf({ row, baseDir: content.baseDir, cli, model: m, innerReviewerModel: im }),
    )
  }

  async resolveIds(ids: string[]): Promise<Record<string, ResolveResult>> {
    if (this.content === null) this.load()
    const out: Record<string, ResolveResult> = {}
    for (const id of ids) {
      const content = this.content
      if (!content) {
        out[id] = { ok: false, reason: 'core/agent:registry-unreadable' }
        continue
      }
      const loaded = content.rows.get(id)
      if (!loaded) out[id] = { ok: false, reason: 'core/agent:unregistered' }
      else if (loaded.invalid !== undefined)
        out[id] = { ok: false, reason: 'core/agent:config-contradiction' }
      else if (!loaded.row.exemption && !loaded.row.owner?.person.trim())
        out[id] = { ok: false, reason: 'core/agent:no-owner' }
      else if (
        loaded.row.tuning &&
        content.tierTable.find(
          (t) => t.tier === loaded.row.tuning!.modelTier && t.cli === loaded.row.cli[0],
        ) === undefined
      ) {
        out[id] = { ok: false, reason: 'core/agent:unknown-tier' }
      } else {
        out[id] = {
          ok: true,
          version: this.versionOfRow(loaded.row, content).version,
          kind: loaded.row.kind,
          contextTokens: loaded.row.tuning?.contextTokens ?? DEFAULT_CONTEXT_TOKENS,
        }
      }
    }
    return out
  }

  async version(agentId: string): Promise<{ version: string; fingerprint: string }> {
    const row = this.row(agentId)
    if (!row || !this.content) throw new Error(`agent "${agentId}" is not a valid registry row`)
    return this.versionOfRow(row, this.content)
  }

  /** An in-process / reviewer row's prompt: its first Markdown source (agents/prompts/*.md), or null. The
   *  sources are fingerprinted, so a prompt change is a new version (K-117). */
  promptOf(agentId: string): string | null {
    const row = this.row(agentId)
    const md = row?.sources?.find((s) => s.endsWith('.md'))
    if (!md || !this.content) return null
    try {
      return readFileSync(resolveSource(this.content.baseDir, md), 'utf8')
    } catch {
      return null
    }
  }

  /** A Pod row's guide (tuning.guide, fingerprinted like its sources), mounted as guide.md; null when unreadable. */
  guideOf(agentId: string): string | null {
    const guide = this.row(agentId)?.tuning?.guide
    if (!guide || !this.content) return null
    try {
      return readFileSync(resolveSource(this.content.baseDir, guide), 'utf8')
    } catch {
      return null
    }
  }

  /** The agent's content version when it can be computed, for ledger rows: recorded, never checked. */
  agentRef(agentId: string): { id: string; version: string } | undefined {
    try {
      const row = this.row(agentId)
      return row && this.content
        ? { id: agentId, version: this.versionOfRow(row, this.content).version }
        : undefined
    } catch {
      return undefined
    }
  }
}
