import { Logger } from '@nestjs/common'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Pool, PoolClient } from 'pg'
import { load as loadYaml } from 'js-yaml'
import { sha256Hex } from '../../core/util/sha256'
import { canonicalJson } from '../../visit/ph'
import { withTransaction } from '../shell'
import { expand, normaliseSigners } from './expand'
import {
  refString,
  type ResolvedBody,
  type ResolvedWorkflow,
  type VersionRef,
  type WorkflowName,
} from './resolved'
import {
  pluginUses,
  validate,
  type AgentResolution,
  type PhView,
  type PrincipalResolution,
  type ValidationError,
} from './validate'
import {
  SCHEMA_VERSIONS,
  workflowSourceSchema,
  type HumanPolicy,
  type WorkflowSource,
} from './workflow-source'

// WFR §2, §7, §10: the registry. Expansion and validation run outside any transaction; the write is
// one short transaction under a per-name advisory lock. Versions are immutable, so the cache is never
// invalidated (only the active pointer is re-read).

export type Principal = string
export type SourceId = string

export type PublishResult =
  | { kind: 'published'; ref: VersionRef; contentHash: string; supersedes?: VersionRef }
  | { kind: 'unchanged'; ref: VersionRef }
  | { kind: 'quarantined'; sourceId: SourceId; errors: ValidationError[]; alertId: string }

export interface PinCheckReport {
  checked: VersionRef[]
  failing: Array<{ ref: VersionRef; errors: ValidationError[] }>
  changed: Array<{
    ref: VersionRef
    plugins: Array<{ pluginId: string; was: string; now: string }>
  }>
  uncoveredSchemaVersions: number[]
}

export class UnknownVersion extends Error {
  constructor(readonly ref: VersionRef) {
    super(`unknown workflow version ${refString(ref)}`)
  }
}

// Downward ports (WFR §15). AGT and EXT.ports Identity bind them; HLT is `HltService`.
export interface AgentResolver {
  resolveIds(ids: string[]): Promise<Record<string, AgentResolution>>
}
export interface PrincipalResolver {
  resolvePrincipals(p: Principal[]): Promise<PrincipalResolution[]>
}
export interface AlertPort {
  raise(
    subject: string,
    cause: 'version-quarantined',
    evidence?: Record<string, unknown>,
  ): Promise<{ alertId: string }>
  recover(subject: string, cause: 'version-quarantined'): Promise<unknown>
}

// Without an AGT binding nothing is admitted (V-27 default deny).
export const DENY_ALL_AGENTS: AgentResolver = {
  resolveIds: async (ids) =>
    Object.fromEntries(ids.map((id) => [id, { ok: false, reason: 'agt-unbound' }])),
}

// Identity over the users table until EXT.ports binds Identity: AccountRole principals always resolve
// (Admin always exists); `email:` and `user:` must be a live users row; `-bot` names are bots.
export class UsersTableIdentity implements PrincipalResolver {
  constructor(private readonly pool: Pool | null) {}

  async resolvePrincipals(ps: Principal[]): Promise<PrincipalResolution[]> {
    const out: PrincipalResolution[] = []
    for (const principal of ps) {
      if (principal.startsWith('accountRole:')) {
        out.push({ principal, userIds: [principal], active: true, bot: false })
        continue
      }
      const value = principal.slice(principal.indexOf(':') + 1)
      const bot = /-bot$/.test(value)
      if (!this.pool) {
        out.push({ principal, userIds: [], active: false, bot })
        continue
      }
      const { rows } = await this.pool.query<{ id: number }>(
        principal.startsWith('email:')
          ? `select id from users where lower(email) = lower($1) and archived_at is null`
          : `select id from users where (name = $1 or lower(email) = lower($1)) and archived_at is null`,
        [value],
      )
      out.push({
        principal,
        userIds: rows.map((r) => `user#${r.id}`),
        active: rows.length > 0,
        bot,
      })
    }
    return out
  }
}

export interface RegistryDeps {
  pool: Pool | null
  ph: PhView
  agents: AgentResolver
  identity: PrincipalResolver
  alerts: AlertPort | null
  builtinSourcesDir: string
  cacheMaxVersions?: number
}

interface Evaluated {
  name: string
  schemaVersion: number
  errors: ValidationError[]
  body?: ResolvedBody
  contentHash?: string
}

const subjectOf = (name: string): string => `workflow:${name}`

export class WorkflowRegistry {
  private readonly logger = new Logger(WorkflowRegistry.name)
  private readonly cache = new Map<string, ResolvedWorkflow>() // LRU by insertion order
  private builtinNamesCache: Set<string> | null = null

  constructor(private readonly deps: RegistryDeps) {}

  // ---------------------------------------------------------------- publish

  publish(src: { yaml: string; by: Principal; origin: 'admin' }): Promise<PublishResult> {
    return this.ingest(src.yaml, src.by, src.origin)
  }

  async reseedBuiltins(): Promise<PublishResult[]> {
    const out: PublishResult[] = []
    for (const { yaml } of this.builtinSources())
      out.push(await this.ingest(yaml, 'accountRole:Admin', 'builtin'))
    return out
  }

  async revalidateQuarantined(id: SourceId, by: Principal): Promise<PublishResult> {
    const { rows } = await this.pool().query<{ body: string; origin: 'builtin' | 'admin' }>(
      `select s.body, s.origin from workflow_source s join version_quarantine q on q.source_id = s.id
        where s.id = $1 and q.state = 'open'`,
      [id],
    )
    if (rows.length === 0) throw new Error(`no open quarantine for source ${id}`)
    return this.ingest(rows[0].body, by, rows[0].origin, id)
  }

  async dismissQuarantine(id: SourceId, by: Principal, reason: string): Promise<void> {
    if (!reason.trim()) throw new Error('dismissQuarantine needs a reason')
    const { rows } = await this.pool().query<{ name: string }>(
      `update version_quarantine set state = 'dismissed', closed_by = $2, closed_at = now(), close_reason = $3
        where source_id = $1 and state = 'open' returning name`,
      [id, by, reason],
    )
    if (rows.length === 0) throw new Error(`no open quarantine for source ${id}`)
    await this.recoverIfClear(rows[0].name)
  }

  /** Pure part of publish (exported for selfchecks and checkPinned). */
  async evaluate(yaml: string, origin: 'builtin' | 'admin'): Promise<Evaluated> {
    let parsed: unknown
    try {
      parsed = loadYaml(yaml)
    } catch (e) {
      return {
        name: 'unknown',
        schemaVersion: 0,
        errors: [
          {
            rule: 'V-01',
            path: '',
            message: `YAML does not parse: ${(e as Error).message.split('\n')[0]}`,
          },
        ],
      }
    }
    const obj = (parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>
    const name = typeof obj.name === 'string' ? obj.name : 'unknown'
    const schemaVersion = typeof obj.schemaVersion === 'number' ? obj.schemaVersion : 0
    if (!(SCHEMA_VERSIONS as readonly number[]).includes(schemaVersion)) {
      return {
        name,
        schemaVersion,
        errors: [
          {
            rule: 'V-01',
            path: '/schemaVersion',
            message: `unknown schemaVersion ${String(obj.schemaVersion)}`,
          },
        ],
      }
    }
    const res = workflowSourceSchema.safeParse(parsed)
    if (!res.success) {
      return {
        name,
        schemaVersion,
        errors: res.error.issues.map((i) => ({
          rule: 'V-02' as const,
          path: `/${i.path.join('/')}`,
          message: i.message,
        })),
      }
    }
    const src: WorkflowSource = res.data
    const { ph } = this.deps
    const manifestOf = (id: string): Record<string, unknown> | null =>
      (ph.entry(id as never)?.manifest as Record<string, unknown> | undefined) ?? null
    const body = expand(src, manifestOf)

    // WI-8: plugin fingerprints and Agent versions.
    for (const u of pluginUses(src)) {
      const e = ph.entry(u.ref.plugin as never)
      if (!e) continue
      body.plugins[`${e.id}@${e.contractMajor}`] = {
        slot: e.slot,
        fingerprint: e.fingerprint,
        failureReasons: e.reasons.map((r) => `${r.element}:${r.name}`),
        ...(e.slot === 'Effector'
          ? {
              target:
                body.stations
                  .flatMap((s) => s.effects)
                  .concat(body.effects)
                  .find((x) => x.effector.plugin === e.id)?.target ?? 'external',
            }
          : {}),
      }
    }
    const agentIds = new Set<string>()
    for (const s of src.stations) {
      for (const p of s.phases) {
        if (p.worker) agentIds.add(p.worker.agent)
        for (const g of p.gates) {
          g.panel?.lanes.forEach((l) => agentIds.add(l.agent))
          if (g.human?.assist) agentIds.add(g.human.assist.agent)
        }
      }
    }
    const resolved = agentIds.size ? await this.deps.agents.resolveIds([...agentIds]) : {}
    const agents = new Map(Object.entries(resolved))
    for (const [id, a] of agents) if (a.ok) body.agents[id] = { version: a.version, kind: a.kind }

    // WI-9: every signer normalised once, resolved once.
    const signers = new Set<string>()
    const collect = (p: HumanPolicy | undefined): void => {
      for (const s of normaliseSigners(p?.signers ?? [])) signers.add(s)
    }
    collect(src.manualIntervention.policy)
    for (const p of Object.values(src.holdRelease?.policies ?? {})) collect(p)
    for (const s of src.stations) {
      for (const p of s.phases)
        for (const g of [...p.gates, ...(p.worker?.units?.join?.gates ?? [])]) collect(g.human)
      for (const l of s.ledgers ?? []) collect(l.edit)
    }
    const principals = new Map(
      (await this.deps.identity.resolvePrincipals([...signers])).map((p) => [p.principal, p]),
    )

    const errors = validate(src, body, {
      origin,
      builtinNames: this.builtinNames(),
      ph,
      agents,
      principals,
    })
    return { name, schemaVersion, errors, body, contentHash: sha256Hex(canonicalJson(body)) }
  }

  private async ingest(
    yaml: string,
    by: Principal,
    origin: 'builtin' | 'admin',
    sourceId?: SourceId,
  ): Promise<PublishResult> {
    const ev = await this.evaluate(yaml, origin)
    const bodyHash = sha256Hex(yaml)
    const result = await withTransaction(this.pool(), async (tx) => {
      await tx.query(`select pg_advisory_xact_lock(hashtext('wfr:' || $1))`, [ev.name])
      const id = sourceId ?? (await this.insertSource(tx, ev, yaml, bodyHash, by, origin))
      if (ev.errors.length > 0 || !ev.body || !ev.contentHash) {
        await tx.query(
          `insert into version_quarantine (source_id, name, errors, alert_id, state) values ($1, $2, $3, $4, 'open')
           on conflict (source_id) do update set errors = excluded.errors, state = 'open',
             closed_by = null, closed_at = null, close_reason = null`,
          [id, ev.name, JSON.stringify(ev.errors), subjectOf(ev.name)],
        )
        return {
          kind: 'quarantined' as const,
          sourceId: id,
          errors: ev.errors,
          alertId: subjectOf(ev.name),
        }
      }
      await tx.query(
        `update version_quarantine set state = 'republished', closed_by = $2, closed_at = now(),
           close_reason = 'validates now' where source_id = $1 and state = 'open'`,
        [id, by],
      )
      // A built-in is one source per image: the one that validates now supersedes the built-in sources of
      // the same name that were quarantined before (an Admin's quarantined source stays for the Admin).
      if (origin === 'builtin') {
        await tx.query(
          `update version_quarantine q set state = 'republished', closed_by = $3, closed_at = now(),
             close_reason = 'superseded by built-in source ' || $2
             from workflow_source s
            where s.id = q.source_id and s.origin = 'builtin' and q.name = $1 and q.state = 'open' and q.source_id <> $2`,
          [ev.name, id, by],
        )
      }
      const { rows: act } = await tx.query<{ version: number; content_hash: string }>(
        `select version, content_hash from workflow_version where name = $1 and state = 'active'`,
        [ev.name],
      )
      if (act[0]?.content_hash === ev.contentHash) {
        return { kind: 'unchanged' as const, ref: { name: ev.name, version: act[0].version } }
      }
      const { rows: mx } = await tx.query<{ n: number }>(
        `select coalesce(max(version), 0) + 1 as n from workflow_version where name = $1`,
        [ev.name],
      )
      const ref = { name: ev.name, version: Number(mx[0].n) }
      if (act[0]) {
        await tx.query(
          `update workflow_version set state = 'superseded', superseded_at = now() where name = $1 and state = 'active'`,
          [ev.name],
        )
      }
      await tx.query(
        `insert into workflow_version (name, version, source_id, state, resolved, schema_version, content_hash,
           plugin_fingerprints, agent_versions) values ($1, $2, $3, 'active', $4, $5, $6, $7, $8)`,
        [
          ref.name,
          ref.version,
          id,
          JSON.stringify({ ...ev.body, ref, contentHash: ev.contentHash }),
          ev.schemaVersion,
          ev.contentHash,
          JSON.stringify(
            Object.fromEntries(Object.entries(ev.body.plugins).map(([k, v]) => [k, v.fingerprint])),
          ),
          JSON.stringify(
            Object.fromEntries(Object.entries(ev.body.agents).map(([k, v]) => [k, v.version])),
          ),
        ],
      )
      return {
        kind: 'published' as const,
        ref,
        contentHash: ev.contentHash,
        ...(act[0] ? { supersedes: { name: ev.name, version: act[0].version } } : {}),
      }
    })
    // After commit (§7): HealthAlert for a quarantine; recovery once nothing is open for the name.
    if (result.kind === 'quarantined') {
      this.logger.warn(
        `workflow=${ev.name} sourceId=${result.sourceId} quarantined: ${ev.errors.length} errors (${ev.errors
          .slice(0, 5)
          .map((e) => e.rule)
          .join(', ')})`,
      )
      if (this.deps.alerts) {
        const { alertId } = await this.deps.alerts.raise(
          subjectOf(ev.name),
          'version-quarantined',
          {
            sourceId: result.sourceId,
            errors: ev.errors.slice(0, 50),
          },
        )
        await this.pool().query(
          `update version_quarantine set alert_id = $2 where source_id = $1`,
          [result.sourceId, alertId],
        )
        return { ...result, alertId }
      }
      return result
    }
    this.logger.log(
      `workflow=${ev.name} result=${result.kind} version=${result.ref.version} by=${by}`,
    )
    await this.recoverIfClear(ev.name)
    return result
  }

  private async insertSource(
    tx: PoolClient,
    ev: Evaluated,
    yaml: string,
    bodyHash: string,
    by: Principal,
    origin: 'builtin' | 'admin',
  ): Promise<string> {
    if (origin === 'builtin') {
      const { rows } = await tx.query<{ id: string }>(
        `select id from workflow_source where origin = 'builtin' and name = $1 and body_hash = $2`,
        [ev.name, bodyHash],
      )
      if (rows[0]) return rows[0].id
    }
    const { rows } = await tx.query<{ id: string }>(
      `insert into workflow_source (name, origin, body, body_hash, submitted_by, schema_version)
       values ($1, $2, $3, $4, $5, $6) returning id`,
      [ev.name, origin, yaml, bodyHash, by, ev.schemaVersion],
    )
    return rows[0].id
  }

  private async recoverIfClear(name: string): Promise<void> {
    if (!this.deps.alerts) return
    const { rows } = await this.pool().query(
      `select 1 from version_quarantine where name = $1 and state = 'open' limit 1`,
      [name],
    )
    if (rows.length === 0) await this.deps.alerts.recover(subjectOf(name), 'version-quarantined')
  }

  // ---------------------------------------------------------------- reads

  async get(ref: VersionRef): Promise<ResolvedWorkflow> {
    const key = refString(ref)
    const hit = this.cache.get(key)
    if (hit) {
      this.cache.delete(key)
      this.cache.set(key, hit)
      return hit
    }
    const { rows } = await this.pool().query<{ resolved: ResolvedWorkflow }>(
      `select resolved from workflow_version where name = $1 and version = $2`,
      [ref.name, ref.version],
    )
    if (!rows[0]) throw new UnknownVersion(ref)
    this.remember(key, rows[0].resolved)
    return rows[0].resolved
  }

  async active(name: WorkflowName): Promise<ResolvedWorkflow | null> {
    const { rows } = await this.pool().query<{ version: number }>(
      `select version from workflow_version where name = $1 and state = 'active'`,
      [name],
    )
    return rows[0] ? this.get({ name, version: rows[0].version }) : null
  }

  async list(): Promise<Array<{ name: WorkflowName; active: number | null; quarantined: number }>> {
    const { rows } = await this.pool().query<{
      name: string
      active: number | null
      quarantined: string
    }>(
      `select n.name,
              (select version from workflow_version v where v.name = n.name and v.state = 'active') as active,
              (select count(*) from version_quarantine q where q.name = n.name and q.state = 'open') as quarantined
         from (select name from workflow_source union select name from workflow_version) n order by n.name`,
    )
    return rows.map((r) => ({ name: r.name, active: r.active, quarantined: Number(r.quarantined) }))
  }

  async preload(refs: VersionRef[]): Promise<void> {
    for (const r of refs) await this.get(r)
  }

  async hasStation(ref: VersionRef, station: string): Promise<boolean> {
    return (await this.get(ref)).stations.some((s) => s.id === station)
  }

  /** FF-03: pinned versions that no longer validate, changed plugin fingerprints, uncovered schemas. */
  async checkPinned(refs: VersionRef[]): Promise<PinCheckReport> {
    const report: PinCheckReport = {
      checked: [],
      failing: [],
      changed: [],
      uncoveredSchemaVersions: [],
    }
    for (const ref of refs) {
      const { rows } = await this.pool().query<{
        body: string
        origin: 'builtin' | 'admin'
        schema_version: number
        plugin_fingerprints: Record<string, string>
      }>(
        `select s.body, s.origin, v.schema_version, v.plugin_fingerprints
           from workflow_version v join workflow_source s on s.id = v.source_id where v.name = $1 and v.version = $2`,
        [ref.name, ref.version],
      )
      if (!rows[0]) throw new UnknownVersion(ref)
      report.checked.push(ref)
      const row = rows[0]
      // readers accept N-1 and N (D-10)
      const newest = Math.max(...SCHEMA_VERSIONS)
      if (row.schema_version < newest - 1 || row.schema_version > newest) {
        if (!report.uncoveredSchemaVersions.includes(row.schema_version))
          report.uncoveredSchemaVersions.push(row.schema_version)
      }
      const ev = await this.evaluate(row.body, row.origin)
      if (ev.errors.length) report.failing.push({ ref, errors: ev.errors })
      const plugins: PinCheckReport['changed'][number]['plugins'] = []
      for (const [key, was] of Object.entries(row.plugin_fingerprints)) {
        const pluginId = key.slice(0, key.lastIndexOf('@'))
        const now = this.deps.ph.entry(pluginId as never)?.fingerprint ?? 'missing'
        if (now !== was) plugins.push({ pluginId, was, now })
      }
      if (plugins.length) report.changed.push({ ref, plugins })
    }
    return report
  }

  // ---------------------------------------------------------------- helpers

  /** Built-in sources shipped in the image (PKD, PKT), one YAML file each, sorted by file name. */
  builtinSources(): Array<{ file: string; yaml: string }> {
    const dir = this.deps.builtinSourcesDir
    let files: string[]
    try {
      files = readdirSync(dir)
        .filter((f) => f.endsWith('.yaml'))
        .sort()
    } catch {
      this.logger.error(`built-in workflow sources directory ${dir} is not readable`)
      return []
    }
    return files.map((file) => ({ file, yaml: readFileSync(join(dir, file), 'utf8') }))
  }

  private builtinNames(): Set<string> {
    if (!this.builtinNamesCache) {
      this.builtinNamesCache = new Set(
        this.builtinSources().map(({ yaml }) => {
          try {
            return String((loadYaml(yaml) as { name?: unknown } | null)?.name ?? '')
          } catch {
            return ''
          }
        }),
      )
    }
    return this.builtinNamesCache
  }

  private remember(key: string, v: ResolvedWorkflow): void {
    this.cache.set(key, v)
    const max = this.deps.cacheMaxVersions ?? 64
    while (this.cache.size > max) this.cache.delete(this.cache.keys().next().value as string)
  }

  private pool(): Pool {
    if (!this.deps.pool)
      throw new Error('WorkflowRegistry: no database configured (core/registry:store-unavailable)')
    return this.deps.pool
  }
}

/** WFR §2 `audience` (fix-1, E8 / K-193): station owner, then the policy's audience, then extra, then
 *  the workflow owner; deduplicated; [] lets EXT fall back to Admin. */
export function audience(
  v: Pick<ResolvedWorkflow, 'stations' | 'owner'>,
  station: string,
  policy?: Pick<HumanPolicy, 'audience'>,
  extra?: Principal[],
): Principal[] {
  const out: Principal[] = []
  const add = (ps: readonly string[] | undefined): void => {
    for (const p of ps ?? []) if (!out.includes(p)) out.push(p)
  }
  add(v.stations.find((s) => s.id === station)?.owner)
  add(policy?.audience)
  add(extra)
  add(v.owner)
  return out
}

/** WFR §5.1a: `RuleFacts.config` for one Run. `read(key)` returns the system config value or undefined;
 *  a repo-scoped key is looked up as `<key>@<repo>` first. A mistyped value is
 *  core/registry:config-invalid (the caller holds the Run), never a silent default. */
export function resolveConfig(
  v: Pick<ResolvedWorkflow, 'config'> & { ref: VersionRef },
  repo: string,
  read: (key: string) => unknown,
):
  | { ok: true; values: Record<string, string | number | boolean> }
  | { ok: false; reason: 'core/registry:config-invalid'; key: string } {
  const values: Record<string, string | number | boolean> = {}
  for (const c of v.config) {
    const base = `workflow.${v.ref.name}.config.${c.key}`
    let raw = c.scope === 'repo' ? read(`${base}@${repo}`) : undefined
    if (raw === undefined) raw = read(base)
    if (raw === undefined) {
      values[c.key] = c.default
      continue
    }
    const coerced =
      c.type === 'boolean'
        ? raw === true || raw === 'true'
          ? true
          : raw === false || raw === 'false'
            ? false
            : undefined
        : c.type === 'number'
          ? typeof raw === 'number'
            ? raw
            : typeof raw === 'string' && raw.trim() !== '' && !isNaN(Number(raw))
              ? Number(raw)
              : undefined
          : typeof raw === 'string'
            ? raw
            : undefined
    if (coerced === undefined)
      return { ok: false, reason: 'core/registry:config-invalid', key: c.key }
    values[c.key] = coerced
  }
  return { ok: true, values }
}
