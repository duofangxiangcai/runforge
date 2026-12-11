// S5 `release-gate` / `release` Sources (PKD §6.1). Every read failure is `failed`, never an empty
// ladder or an empty record list (F-222); a level that is not yet observed deployed or bound waits
// in Hold(awaiting) through the declared infra-resumable reasons (K-369).
import { load as loadYaml } from 'js-yaml'
import type {
  JsonValue,
  SourceManifest,
  SourcePlugin,
  SourceRequest,
  SourceResult,
} from '../../../visit/ph/sdk'
import {
  callContext,
  fromPort,
  isObj,
  manifestOf,
  portFailed,
  sized,
  str,
  unconfigured,
} from '../../lib/plugin'
import {
  judgeDeploy,
  levelParam,
  parseLadder,
  type DeployRecord,
  type Level,
  type ProbeResult,
} from './lib/release'
import type {
  DeployObservationReadPort,
  ProbeFactsView,
  ReleaseConfigReadPort,
  ReleaseGitReadPort,
} from './lib/ports'

const m = (id: string) => manifestOf<SourceManifest>(id)

export const LADDER: SourcePlugin = {
  manifest: m('pkd/source/ladder'),
  async read(req, ports) {
    const port = ports['configRepo.read'] as ReleaseConfigReadPort
    if (!port.readLadder) return unconfigured('configRepo.read.readLadder (release ladder)')
    const r = await port.readLadder(req.run.repo, callContext(req))
    // No ladder is a configuration fault, never `[]` (F-222): the Repeat would release nothing.
    if (r.kind === 'absent')
      return {
        kind: 'failed',
        reason: 'content-invalid',
        detail: { message: `no release ladder for ${req.run.repo}: ${r.why}` },
      }
    if (r.kind === 'failed') return portFailed(r)
    const p = parseLadder(r.value)
    if (!p.ok) return { kind: 'failed', reason: 'content-invalid', detail: { message: p.why } }
    // The value is an array: ENG expands one Repeat instance per element (Repeat `over`).
    return sized(p.levels as unknown as JsonValue, this.manifest.maxBytes)
  },
}

/** The level and merge commit a body-station read is about, or a failed result to return. */
export function levelContext(
  req: Pick<SourceRequest, 'params' | 'ref' | 'run'>,
): { ok: true; level: Level; mergeSha: string; app: string } | { ok: false; result: SourceResult } {
  const level = levelParam(req.params)
  if (!level) {
    return {
      ok: false,
      result: {
        kind: 'failed',
        reason: 'content-invalid',
        detail: { message: 'params.level (the Repeat instance) is missing or invalid' },
      },
    }
  }
  const p = isObj(req.params) ? req.params : {}
  const lv = isObj(p.level) ? p.level : {}
  const mergeSha =
    (req.ref.kind === 'merged' && req.ref.sha) ||
    str(req.params, 'mergeSha') ||
    (typeof lv.mergeSha === 'string' ? lv.mergeSha : null)
  if (!mergeSha) {
    return {
      ok: false,
      result: {
        kind: 'failed',
        reason: 'content-invalid',
        detail: { message: 'the merge commit is not known (ref merged / params.mergeSha)' },
      },
    }
  }
  return {
    ok: true,
    level,
    mergeSha,
    app: level.app ?? req.run.repo.split('/').pop() ?? req.run.repo,
  }
}

export const DEPLOY_RECORDS: SourcePlugin = {
  manifest: m('pkd/source/deploy-records'),
  async read(req, ports) {
    const ctx = levelContext(req)
    if (!ctx.ok) return ctx.result
    const port = ports['deployObservation.read'] as DeployObservationReadPort
    const r = await port.readDeployments(ctx.level.env, ctx.app, callContext(req))
    if (r.kind === 'failed') return portFailed(r)
    const j = judgeDeploy(ctx.mergeSha, r.kind === 'content' ? r.value : [])
    if (j.kind === 'not-observed') {
      return {
        kind: 'failed',
        reason: 'deploy-not-observed',
        detail: {
          message:
            j.because === 'revision-mismatch'
              ? `${ctx.level.env} runs ${j.actual}, not the merge ${ctx.mergeSha}`
              : `no settled deployment of ${ctx.mergeSha} on ${ctx.level.env} yet`,
          data: { level: ctx.level.index, env: ctx.level.env, mergeSha: ctx.mergeSha },
        },
      }
    }
    const record: DeployRecord = {
      level: ctx.level.index,
      env: ctx.level.env,
      mergeSha: ctx.mergeSha,
      observedAt: req.meta.now,
      status: j.kind === 'deployed' ? 'synced' : 'failed',
      build: j.build,
      before: null,
    }
    return sized(record as unknown as JsonValue, this.manifest.maxBytes)
  },
}

/** The probes the observation port can answer for one level: `health` and `sync` (at the merge). */
export function probeResults(
  p: ProbeFactsView,
  declared: readonly string[],
  mergeSha: string,
  at: string,
): ProbeResult[] {
  const names = declared.length > 0 ? declared : ['health', 'sync']
  return names.map((probe) => {
    if (probe === 'health')
      return { probe, passed: p.health === 'Healthy', at, detail: `health ${p.health}` }
    if (probe === 'sync') {
      const ok = p.sync === 'Synced' && p.revision === mergeSha
      return {
        probe,
        passed: ok,
        at,
        detail: `sync ${p.sync} at ${p.revision ?? 'unknown revision'}`,
      }
    }
    // A declared probe nobody can observe is red, never skipped (K-371).
    return { probe, passed: false, at, detail: 'the observation port has no such probe' }
  })
}

export const PROBES: SourcePlugin = {
  manifest: m('pkd/source/probes'),
  async read(req, ports) {
    const ctx = levelContext(req)
    if (!ctx.ok) return ctx.result
    const port = ports['deployObservation.read'] as DeployObservationReadPort
    const r = await port.readProbe(ctx.level.env, ctx.app, callContext(req))
    return fromPort(r, this.manifest.maxBytes, (p) => ({
      level: ctx.level.index,
      env: ctx.level.env,
      probes: probeResults(p, ctx.level.probes, ctx.mergeSha, req.meta.now) as unknown as JsonValue,
    }))
  },
}

export const RUNTIME_BINDING: SourcePlugin = {
  manifest: m('pkd/source/runtime-binding'),
  async read(req, ports) {
    const port = ports['configRepo.read'] as ReleaseConfigReadPort
    if (!port.readRuntimeBinding) return unconfigured('configRepo.read.readRuntimeBinding')
    const r = await port.readRuntimeBinding(req.run.repo, callContext(req))
    const await_ = str(req.params, 'mode') === 'await'
    if (r.kind === 'failed') return portFailed(r)
    const active = r.kind === 'content' && r.value.active
    if (!active) {
      // `mode: probe` states the absence (the go gate asks a person, K-370); `mode: await` waits for it.
      const why = r.kind === 'absent' ? r.why : `the binding of ${req.run.repo} is not active`
      return await_
        ? { kind: 'failed', reason: 'binding-not-active', detail: { message: why } }
        : { kind: 'absent', why }
    }
    return sized({ ...r.value } as unknown as JsonValue, this.manifest.maxBytes)
  },
}

const CI_RESERVED = new Set([
  'stages',
  'variables',
  'include',
  'default',
  'workflow',
  'image',
  'services',
  'before_script',
  'after_script',
  'cache',
])

/** The job names of a GitLab CI file (top-level keys that are neither hidden nor reserved). */
export function ciJobs(text: string): { ok: true; jobs: string[] } | { ok: false; why: string } {
  let doc: unknown
  try {
    doc = loadYaml(text)
  } catch (e) {
    return { ok: false, why: `CI file does not parse: ${(e as Error).message.split('\n')[0]}` }
  }
  if (!isObj(doc as JsonValue)) return { ok: false, why: 'CI file is not a mapping' }
  return {
    ok: true,
    jobs: Object.keys(doc as object).filter((k) => !k.startsWith('.') && !CI_RESERVED.has(k)),
  }
}

/** The release declaration: `deployJobs` (or `deployJob`) the pipeline has to carry, and `branch`. */
export function parseDeclaration(
  text: string,
): { ok: true; deployJobs: string[]; branch: string | null } | { ok: false; why: string } {
  let doc: unknown
  try {
    doc = loadYaml(text)
  } catch (e) {
    return {
      ok: false,
      why: `release declaration does not parse: ${(e as Error).message.split('\n')[0]}`,
    }
  }
  if (!isObj(doc as JsonValue)) return { ok: false, why: 'release declaration is not a mapping' }
  const o = doc as Record<string, unknown>
  const jobs = Array.isArray(o.deployJobs)
    ? o.deployJobs.filter((j): j is string => typeof j === 'string')
    : typeof o.deployJob === 'string'
      ? [o.deployJob]
      : []
  return { ok: true, deployJobs: jobs, branch: typeof o.branch === 'string' ? o.branch : null }
}

export const PIPELINE_DECLARATION: SourcePlugin = {
  manifest: m('pkd/source/pipeline-declaration'),
  async read(req, ports) {
    const port = ports['gitHost.read'] as ReleaseGitReadPort
    const ref = req.ref.sha ?? str(req.params, 'ref') ?? 'HEAD'
    const declPath = str(req.params, 'path') ?? '.workbench/release.yml'
    const ciPath = str(req.params, 'ciPath') ?? '.gitlab-ci.yml'
    const decl = await port.readFile(req.run.repo, ref, declPath, 32 * 1024, callContext(req))
    if (decl.kind === 'failed') return portFailed(decl)
    // No declaration: nothing to contradict, stated as absent.
    if (decl.kind === 'absent')
      return { kind: 'absent', why: `no release declaration at ${declPath}` }
    const d = parseDeclaration(decl.value)
    if (!d.ok) return { kind: 'failed', reason: 'content-invalid', detail: { message: d.why } }
    const ci = await port.readFile(req.run.repo, ref, ciPath, 32 * 1024, callContext(req))
    if (ci.kind === 'failed') return portFailed(ci)
    const jobs = ci.kind === 'absent' ? { ok: true as const, jobs: [] } : ciJobs(ci.value)
    if (!jobs.ok)
      return { kind: 'failed', reason: 'content-invalid', detail: { message: jobs.why } }
    return sized(
      {
        declPath,
        ciPath,
        ref,
        deployJobs: d.deployJobs,
        branch: d.branch,
        pipelineJobs: jobs.jobs,
        ciFilePresent: ci.kind === 'content',
      },
      this.manifest.maxBytes,
    )
  },
}

export const PROTECTED_BRANCH: SourcePlugin = {
  manifest: m('pkd/source/protected-branch'),
  async read(req, ports) {
    const port = ports['gitHost.read'] as ReleaseGitReadPort
    if (!port.readProtectedBranch) return unconfigured('gitHost.read.readProtectedBranch')
    const branch = str(req.params, 'branch') ?? 'main'
    const r = await port.readProtectedBranch(req.run.repo, branch, callContext(req))
    // An unprotected branch is a fact (protected: false), not an absence.
    if (r.kind === 'absent')
      return sized(
        { branch, protected: false, pushAccess: [], mergeAccess: [], allowForcePush: false },
        this.manifest.maxBytes,
      )
    return fromPort(r, this.manifest.maxBytes, (v) => ({ ...v }) as unknown as JsonValue)
  },
}

export const S5_SOURCES: SourcePlugin[] = [
  LADDER,
  DEPLOY_RECORDS,
  PROBES,
  RUNTIME_BINDING,
  PIPELINE_DECLARATION,
  PROTECTED_BRANCH,
]
