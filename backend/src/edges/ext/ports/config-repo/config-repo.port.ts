import { GitLabHttpClient } from '../../../../core/gitlab/gitlab-http-client'
import { resolveGitLabBaseUrl } from '../../../../core/gitlab/gitlab-base-url'
import { fail, gitlabHttp, ok, refusalReason } from '../gitlab/gitlab-http'
import type { MrRef } from '../gitlab/git-host.port'
import { registerSecret } from '../mask'
import {
  ABSENT_RESPONSE,
  failedRead,
  failedWrite,
  hiddenMarker,
  marker,
  read,
  spec,
  writeOutcome,
} from '../port-support'
import {
  ExtPortError,
  type CallContext,
  type OutboundWrapper,
  type PortRead,
  type RawResponse,
  type WriteContext,
  type WriteOutcome,
} from '../types'
import { isRecord } from '../../../../core/util/is-record'

// ConfigRepoPort (EXT §2.3; fix-2: the runtime profile has one reader path). The configuration
// repository (HARNESS_CONFIG_REPO, at HARNESS_CONFIG_REF or its default branch) holds:
//   <profiles>/<name>.json          { "commands": { "<cmd>": ["argv", ...] }, "image": "<ref>" }
//   <bindings>/<group>/<repo>.json  one binding per worked repository:
//     { "profiles":   { "<name>": { "active": true, "credentialAllow": [{ "path": "<glob>", "pattern"?: "<name>" }] } },
//       "pathPolicy": { "sensitive": [], "ui": [], "protected": [], "ci": [], "ciTemplates"?: {}, "ciAllowedKeys"?: [], "docClasses"?: {} },
//       "ladder":     [ ... release levels, lowest first ... ],
//       "runtime":    { "env"?: "<env>", "profileKey"?: "<name>", "active": true } }
// <profiles> = HARNESS_CONFIG_PROFILES_PATH (default `profiles`), <bindings> = EXT_CONFIG_BINDINGS_PATH
// (default `bindings`). Bindings change only through proposeBinding (an MR a person reviews).

export interface RuntimeProfileFact {
  profileKey: string
  commands: Record<string, string[]>
  image: string
  credentialAllow: Array<{ path: string; pattern?: string }>
  configRev: string
  source: { configRev: string; declPath: string; declSha: string }
}

export interface PathPolicy {
  sensitive: string[]
  ui: string[]
  protected: string[]
  ci: string[]
  ciTemplates?: Record<string, string>
  ciAllowedKeys?: string[]
  docClasses?: Record<string, 'L1' | 'L2' | 'L3' | 'L4' | 'L5'>
}

export interface RuntimeBinding {
  repo: string
  env?: string
  profileKey?: string
  active: boolean
  observedAt?: string
}

export interface BindingChange {
  repo: string
  binding: Record<string, unknown> // the sections to set; sections the file has and this omits are kept (PKT)
  title?: string
  branch?: string // the MR's source branch (PKT: one per Run, so merge-binding-mr finds it); default per idem key
  profiles?: Record<string, unknown> // profiles/<name>.json written in the same commit (PKT: the Run's new profile)
}

export interface ConfigRepoPort {
  readRuntimeProfile(
    sel: { repo?: string; project?: string; name?: string; profile?: string; ref?: string | null },
    ctx?: CallContext,
  ): Promise<PortRead<RuntimeProfileFact>>
  readPathPolicy(repo: string, ctx: CallContext): Promise<PortRead<PathPolicy>>
  readLadder(repo: string, ctx: CallContext): Promise<PortRead<unknown[]>>
  readRuntimeBinding(repo: string, ctx: CallContext): Promise<PortRead<RuntimeBinding>>
  proposeBinding(
    change: BindingChange,
    w: WriteContext & { expect: string },
  ): Promise<WriteOutcome<MrRef>>
  confirm(
    op: 'proposeBinding' | { kind: 'proposeBinding' } | { kind: 'merge'; ref: MrRef },
    w: WriteContext,
  ): Promise<PortRead<{ applied: boolean; value?: unknown }>>
  // PKT merge-binding-mr: merge a binding MR at the head sha CI judged (`expect`); the config repo's path.
  merge(
    ref: MrRef,
    w: WriteContext & { expect: string },
  ): Promise<WriteOutcome<{ mergeSha: string }>>
  projectPath(): string | null
}

export const CONFIG_REPO_PORT = Symbol('CONFIG_REPO_PORT')

export interface ConfigRepoConfig {
  baseUrl: string
  repo: string
  ref?: string
  readToken: string
  writeToken?: string
  profilesPath: string
  bindingsPath: string
}

export function readConfigRepoConfig(
  env: Record<string, string | undefined>,
): ConfigRepoConfig | null {
  const baseUrl = resolveGitLabBaseUrl(env, 'WORKFLOW_GITLAB_BASE_URL')
  const repo = env.HARNESS_CONFIG_REPO?.trim()
  const readToken = (
    env.HARNESS_CONFIG_GITLAB_TOKEN ??
    env.EXT_GITLAB_READ_TOKEN ??
    env.WORKFLOW_GITLAB_TOKEN
  )?.trim()
  if (!baseUrl || !repo || !readToken) return null
  const writeToken =
    (env.HARNESS_CONFIG_GITLAB_WRITE_TOKEN ?? env.EXT_GITLAB_WRITE_TOKEN)?.trim() || undefined
  return {
    baseUrl,
    repo,
    ...(env.HARNESS_CONFIG_REF?.trim() ? { ref: env.HARNESS_CONFIG_REF.trim() } : {}),
    readToken,
    ...(writeToken ? { writeToken } : {}),
    profilesPath: trimSlashes(env.HARNESS_CONFIG_PROFILES_PATH?.trim() || 'profiles'),
    bindingsPath: trimSlashes(env.EXT_CONFIG_BINDINGS_PATH?.trim() || 'bindings'),
  }
}

interface FileAt {
  content: string
  blobSha: string
  commitSha: string // the config ref's commit = configRev
}

export class GitLabConfigRepoPort implements ConfigRepoPort {
  private readonly reader?: GitLabHttpClient
  private readonly writer?: GitLabHttpClient

  constructor(
    private readonly cfg: ConfigRepoConfig | null,
    private readonly w: OutboundWrapper,
    fetchFn?: (url: string, init?: RequestInit) => Promise<Response>,
  ) {
    if (!cfg) return
    registerSecret(cfg.readToken)
    registerSecret(cfg.writeToken)
    const f = fetchFn ? { fetchFn } : {}
    this.reader = new GitLabHttpClient({
      baseUrl: cfg.baseUrl,
      token: cfg.readToken,
      maxAttempts: 1,
      ...f,
    })
    if (cfg.writeToken)
      this.writer = new GitLabHttpClient({
        baseUrl: cfg.baseUrl,
        token: cfg.writeToken,
        maxAttempts: 1,
        ...f,
      })
  }

  bindingPath(repo: string): string {
    return `${this.cfg!.bindingsPath}/${repo}.json`
  }

  readRuntimeProfile(
    sel: { repo?: string; project?: string; name?: string; profile?: string; ref?: string | null },
    ctx: CallContext = { correlation: {} },
  ): Promise<PortRead<RuntimeProfileFact>> {
    if (!this.reader) return Promise.resolve(unconfiguredRead('readRuntimeProfile'))
    const repo = sel.repo ?? sel.project ?? ''
    const name = sel.name ?? sel.profile ?? ''
    return read(
      this.w,
      spec(
        'gitlab-read',
        'readRuntimeProfile',
        'read',
        async (signal) => {
          const ref = await this.ref(signal)
          if (typeof ref !== 'string') return ref
          const profPath = `${this.cfg!.profilesPath}/${name}.json`
          const prof = await this.file(profPath, ref, signal)
          if (prof === null) {
            throw new ExtPortError(
              'core/external:profile-unknown',
              `no profile "${name}" in ${this.cfg!.repo}@${ref}`,
              { profile: name, configRev: ref },
            )
          }
          if ('ok' in prof) return prof
          const p = parseJson(prof.content, profPath) as { commands?: unknown; image?: unknown }
          if (
            !isRecord(p.commands) ||
            typeof p.image !== 'string' ||
            !Object.values(p.commands).every(
              (v) => Array.isArray(v) && v.every((x) => typeof x === 'string'),
            )
          ) {
            throw new ExtPortError(
              'core/external:malformed',
              `${profPath}: needs { commands: { name: string[] }, image: string }`,
            )
          }
          const b = await this.binding(repo, ref, signal)
          if (b === null) return ABSENT_RESPONSE
          if ('ok' in b) return b
          const entry = isRecord(b.json.profiles) ? b.json.profiles[name] : undefined
          if (!isRecord(entry) || entry.active === false) return ABSENT_RESPONSE
          const allow = Array.isArray(entry.credentialAllow) ? entry.credentialAllow : []
          if (
            !allow.every(
              (a) =>
                isRecord(a) &&
                typeof a.path === 'string' &&
                (a.pattern === undefined || typeof a.pattern === 'string'),
            )
          ) {
            throw new ExtPortError(
              'core/external:malformed',
              `${b.path}: credentialAllow entries need { path, pattern? }`,
            )
          }
          return {
            ok: true,
            value: {
              profileKey: name,
              commands: p.commands as Record<string, string[]>,
              image: p.image,
              credentialAllow: allow as Array<{ path: string; pattern?: string }>,
              configRev: b.file.commitSha,
              source: { configRev: b.file.commitSha, declPath: b.path, declSha: b.file.blobSha },
            },
          }
        },
        `runtimeProfile:${repo}:${name}`,
      ),
      ctx,
      'not-yet',
    )
  }

  readPathPolicy(repo: string, ctx: CallContext): Promise<PortRead<PathPolicy>> {
    return this.bindingSection('readPathPolicy', repo, ctx, (b, path) => {
      const p = b.pathPolicy
      if (p === undefined) return undefined
      const lists = ['sensitive', 'ui', 'protected', 'ci'] as const
      if (!isRecord(p) || !lists.every((k) => p[k] === undefined || isStrings(p[k]))) {
        throw new ExtPortError(
          'core/external:malformed',
          `${path}: pathPolicy lists must be string arrays`,
        )
      }
      return {
        sensitive: (p.sensitive as string[] | undefined) ?? [],
        ui: (p.ui as string[] | undefined) ?? [],
        protected: (p.protected as string[] | undefined) ?? [],
        ci: (p.ci as string[] | undefined) ?? [],
        ...(isRecord(p.ciTemplates)
          ? { ciTemplates: p.ciTemplates as Record<string, string> }
          : {}),
        ...(isStrings(p.ciAllowedKeys) ? { ciAllowedKeys: p.ciAllowedKeys as string[] } : {}),
        ...(isRecord(p.docClasses) ? { docClasses: p.docClasses as PathPolicy['docClasses'] } : {}),
      }
    })
  }

  readLadder(repo: string, ctx: CallContext): Promise<PortRead<unknown[]>> {
    return this.bindingSection('readLadder', repo, ctx, (b, path) => {
      if (b.ladder === undefined) return undefined
      if (!Array.isArray(b.ladder) || b.ladder.length === 0) {
        throw new ExtPortError(
          'core/external:malformed',
          `${path}: ladder must be a non-empty array`,
        )
      }
      return b.ladder
    })
  }

  readRuntimeBinding(repo: string, ctx: CallContext): Promise<PortRead<RuntimeBinding>> {
    return this.bindingSection('readRuntimeBinding', repo, ctx, (b, path, file) => {
      const r = b.runtime
      if (r === undefined) return undefined
      if (!isRecord(r) || typeof r.active !== 'boolean') {
        throw new ExtPortError(
          'core/external:malformed',
          `${path}: runtime needs { active: boolean }`,
        )
      }
      return {
        repo,
        ...(typeof r.env === 'string' ? { env: r.env } : {}),
        ...(typeof r.profileKey === 'string' ? { profileKey: r.profileKey } : {}),
        active: r.active,
        observedAt: file.commitSha,
      }
    })
  }

  async proposeBinding(
    change: BindingChange,
    w: WriteContext & { expect: string },
  ): Promise<WriteOutcome<MrRef>> {
    if (!this.writer || !this.cfg)
      return failedWrite(
        'gitlab-write',
        'proposeBinding',
        'core/plugin-host:port-unconfigured',
        'configuration repository write access is not configured',
      )
    if (!w.scope.repositories.includes(change.repo)) {
      return failedWrite(
        'gitlab-write',
        'proposeBinding',
        'core/external:scope-rejected',
        `repository ${change.repo} is not in the Run/Plan repository set`,
        { repo: change.repo },
      )
    }
    const cfg = this.cfg
    const project = enc(cfg.repo)
    const mark = marker(w.idempotencyKey)
    const path = this.bindingPath(change.repo)
    const branch =
      change.branch ??
      `wb/binding/${change.repo.replace(/[^A-Za-z0-9._-]+/g, '-')}-${w.idempotencyKey.slice(0, 12)}`
    return writeOutcome(
      await this.w.call(
        spec('gitlab-write', 'proposeBinding', 'write', async (signal) => {
          const existing = await this.findByMarker(this.writer!, mark, signal)
          if (existing) return applied(existing, true)
          const target = await this.ref(signal, this.writer!)
          if (typeof target !== 'string') return target
          const head = await gitlabHttp(
            this.writer!,
            'GET',
            `/projects/${project}/repository/branches/${enc(target)}`,
            signal,
          )
          if (!ok(head)) return fail(head)
          const headSha = String((head.json as { commit?: { id?: unknown } }).commit?.id ?? '')
          if (w.expect && headSha !== w.expect) {
            return {
              ok: true,
              value: { kind: 'version-mismatch', current: headSha } as WriteOutcome<MrRef>,
            }
          }
          const present = await this.file(path, headSha, signal, this.writer!)
          if (present !== null && 'ok' in present) return present
          const kept = present === null ? {} : parseJson(present.content, path)
          const actions = [
            {
              action: present === null ? 'create' : 'update',
              file_path: path,
              content: `${JSON.stringify({ ...(isRecord(kept) ? kept : {}), ...change.binding }, null, 2)}\n`,
            },
          ]
          for (const [name, body] of Object.entries(change.profiles ?? {})) {
            const profPath = `${cfg.profilesPath}/${name}.json`
            const prof = await this.file(profPath, headSha, signal, this.writer!)
            if (prof !== null && 'ok' in prof) return prof
            actions.push({
              action: prof === null ? 'create' : 'update',
              file_path: profPath,
              content: `${JSON.stringify(body, null, 2)}\n`,
            })
          }
          const commit = await gitlabHttp(
            this.writer!,
            'POST',
            `/projects/${project}/repository/commits`,
            signal,
            {
              body: {
                branch,
                start_sha: headSha,
                commit_message: `Binding for ${change.repo}\n\n${mark}`,
                actions,
              },
            },
          )
          if (!ok(commit) && !(commit.status === 400 && /already exists/i.test(commit.text))) {
            if (commit.status === 400 || commit.status === 422)
              return refusedOf(commit.status, commit.text)
            return fail(commit)
          }
          const mr = await gitlabHttp(
            this.writer!,
            'POST',
            `/projects/${project}/merge_requests`,
            signal,
            {
              body: {
                source_branch: branch,
                target_branch: target,
                title: change.title ?? `Runtime binding for ${change.repo}`,
                description: `Proposed by the workbench for ${change.repo}.\n\n${hiddenMarker(w.idempotencyKey)}`,
                remove_source_branch: true,
              },
            },
          )
          if (ok(mr))
            return applied(
              { project: cfg.repo, iid: Number((mr.json as { iid?: unknown }).iid) },
              false,
            )
          if (mr.status === 409) {
            const again = await this.findByMarker(this.writer!, mark, signal)
            if (again) return applied(again, true)
          }
          if (mr.status === 400 || mr.status === 409 || mr.status === 422)
            return refusedOf(mr.status, mr.text)
          return fail(mr)
        }),
        {
          correlation: w.correlation,
          ...(w.signal ? { signal: w.signal } : {}),
          ...(w.deadline ? { deadline: w.deadline } : {}),
        },
      ),
    )
  }

  projectPath(): string | null {
    return this.cfg?.repo ?? null
  }

  async merge(
    ref: MrRef,
    w: WriteContext & { expect: string },
  ): Promise<WriteOutcome<{ mergeSha: string }>> {
    if (!this.writer || !this.cfg)
      return failedWrite(
        'gitlab-write',
        'merge',
        'core/plugin-host:port-unconfigured',
        'configuration repository write access is not configured',
      )
    if (ref.project !== this.cfg.repo)
      return failedWrite(
        'gitlab-write',
        'merge',
        'core/external:scope-rejected',
        `${ref.project} is not the configuration repository`,
      )
    const path = `/projects/${enc(ref.project)}/merge_requests/${ref.iid}`
    return writeOutcome(
      await this.w.call(
        spec('gitlab-write', 'merge', 'write', async (signal) => {
          const h = await gitlabHttp(this.writer!, 'PUT', `${path}/merge`, signal, {
            body: { sha: w.expect },
          })
          const mergeSha = (j: unknown) =>
            String(
              (j as { merge_commit_sha?: unknown; squash_commit_sha?: unknown }).merge_commit_sha ??
                (j as { squash_commit_sha?: unknown }).squash_commit_sha ??
                '',
            )
          if (ok(h)) return applied({ mergeSha: mergeSha(h.json) }, false)
          if (![405, 406, 409, 422].includes(h.status)) return fail(h)
          const cur = await gitlabHttp(this.writer!, 'GET', path, signal)
          if (!ok(cur)) return fail(cur)
          const mr = cur.json as { state?: unknown; sha?: unknown }
          if (mr.state === 'merged') return applied({ mergeSha: mergeSha(cur.json) }, true)
          if (h.status === 409 || String(mr.sha ?? '') !== w.expect) {
            return {
              ok: true,
              value: { kind: 'version-mismatch', current: String(mr.sha ?? '') } as WriteOutcome<{
                mergeSha: string
              }>,
            }
          }
          return {
            ok: true,
            value: {
              kind: 'refused',
              verbatim: refusalReason(h.status, h.text),
              needsRebase: false,
            } as WriteOutcome<{ mergeSha: string }>,
          }
        }),
        {
          correlation: w.correlation,
          ...(w.signal ? { signal: w.signal } : {}),
          ...(w.deadline ? { deadline: w.deadline } : {}),
        },
      ),
    )
  }

  confirm(
    op: 'proposeBinding' | { kind: 'proposeBinding' } | { kind: 'merge'; ref: MrRef },
    w: WriteContext,
  ): Promise<PortRead<{ applied: boolean; value?: unknown }>> {
    if (!this.reader) return Promise.resolve(unconfiguredRead('confirm'))
    if (typeof op === 'object' && op.kind === 'merge') {
      const ref = op.ref
      return read(
        this.w,
        spec('gitlab-read', 'confirm.merge', 'read', async (signal) => {
          const h = await gitlabHttp(
            this.reader!,
            'GET',
            `/projects/${enc(ref.project)}/merge_requests/${ref.iid}`,
            signal,
          )
          if (!ok(h)) return fail(h)
          return {
            ok: true,
            value: { applied: (h.json as { state?: unknown }).state === 'merged' },
          }
        }),
        { correlation: w.correlation, fresh: true },
      )
    }
    const mark = marker(w.idempotencyKey)
    return read(
      this.w,
      spec('gitlab-read', 'confirm.proposeBinding', 'read', async (signal) => {
        const found = await this.findByMarker(this.reader!, mark, signal)
        return { ok: true, value: found ? { applied: true, value: found } : { applied: false } }
      }),
      { correlation: w.correlation, fresh: true },
    )
  }

  // ---- helpers

  private bindingSection<T>(
    op: string,
    repo: string,
    ctx: CallContext,
    pick: (b: Record<string, unknown>, path: string, file: FileAt) => T | undefined,
  ): Promise<PortRead<T>> {
    if (!this.reader) return Promise.resolve(unconfiguredRead(op))
    return read(
      this.w,
      spec(
        'gitlab-read',
        op,
        'read',
        async (signal) => {
          const ref = await this.ref(signal)
          if (typeof ref !== 'string') return ref
          const b = await this.binding(repo, ref, signal)
          if (b === null) return ABSENT_RESPONSE
          if ('ok' in b) return b
          const v = pick(b.json, b.path, b.file)
          return v === undefined ? ABSENT_RESPONSE : { ok: true, value: v }
        },
        `${op}:${repo}`,
      ),
      ctx,
    )
  }

  private async binding(
    repo: string,
    ref: string,
    signal: AbortSignal,
  ): Promise<
    { json: Record<string, unknown>; path: string; file: FileAt } | RawResponse<never> | null
  > {
    const path = this.bindingPath(repo)
    const f = await this.file(path, ref, signal)
    if (f === null || 'ok' in f) return f
    const json = parseJson(f.content, path)
    if (!isRecord(json))
      throw new ExtPortError('core/external:malformed', `${path}: a binding is a JSON object`)
    return { json, path, file: f }
  }

  private async ref(
    signal: AbortSignal,
    client = this.reader!,
  ): Promise<string | RawResponse<never>> {
    if (this.cfg!.ref) return this.cfg!.ref
    const p = await gitlabHttp(client, 'GET', `/projects/${enc(this.cfg!.repo)}`, signal)
    if (!ok(p)) return fail(p)
    return String((p.json as { default_branch?: unknown }).default_branch ?? 'main')
  }

  private async file(
    path: string,
    ref: string,
    signal: AbortSignal,
    client = this.reader!,
  ): Promise<FileAt | RawResponse<never> | null> {
    const h = await gitlabHttp(
      client,
      'GET',
      `/projects/${enc(this.cfg!.repo)}/repository/files/${enc(path)}`,
      signal,
      { query: { ref } },
    )
    if (h.status === 404) return null
    if (!ok(h)) return fail(h)
    const j = h.json as {
      content?: unknown
      encoding?: unknown
      blob_id?: unknown
      commit_id?: unknown
    }
    const raw = typeof j.content === 'string' ? j.content : ''
    return {
      content: j.encoding === 'base64' ? Buffer.from(raw, 'base64').toString('utf8') : raw,
      blobSha: String(j.blob_id ?? ''),
      commitSha: String(j.commit_id ?? ''),
    }
  }

  private async findByMarker(
    client: GitLabHttpClient,
    mark: string,
    signal: AbortSignal,
  ): Promise<MrRef | null> {
    const h = await gitlabHttp(
      client,
      'GET',
      `/projects/${enc(this.cfg!.repo)}/merge_requests`,
      signal,
      {
        query: { state: 'all', search: mark, in: 'description', per_page: 20 },
      },
    )
    if (!ok(h))
      throw new Error(`listing merge requests of ${this.cfg!.repo} failed: HTTP ${h.status}`)
    const mr = (Array.isArray(h.json) ? h.json : []).find((m) =>
      String((m as { description?: unknown }).description ?? '').includes(mark),
    ) as { iid?: unknown } | undefined
    return mr ? { project: this.cfg!.repo, iid: Number(mr.iid) } : null
  }
}

function applied<T>(value: T, confirmed: boolean): RawResponse<WriteOutcome<T>> {
  return { ok: true, value: { kind: 'applied', value, confirmedByReadBack: confirmed } }
}

function refusedOf(status: number, text: string): RawResponse<WriteOutcome<MrRef>> {
  return {
    ok: true,
    value: { kind: 'refused', verbatim: refusalReason(status, text), needsRebase: false },
  }
}

function parseJson(text: string, path: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw new ExtPortError('core/external:malformed', `${path} is not valid JSON`)
  }
}

function unconfiguredRead<T>(op: string): PortRead<T> {
  return failedRead(
    'gitlab-read',
    op,
    'core/plugin-host:port-unconfigured',
    'the configuration repository is not configured',
  )
}

const enc = encodeURIComponent
const trimSlashes = (s: string): string => s.replace(/^\/+|\/+$/g, '')
const isStrings = (v: unknown): boolean => Array.isArray(v) && v.every((x) => typeof x === 'string')
