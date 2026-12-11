import { Logger } from '@nestjs/common'
import type { Queryable } from '../../../../engine/shell'
import { resolveGitLabBaseUrl } from '../../../../core/gitlab/gitlab-base-url'
import { GitLabHttpClient, type GitLabQuery } from '../../../../core/gitlab/gitlab-http-client'
import { fail, gitlabHttp, ok, refusalReason, type Http } from './gitlab-http'
import { errorMessage } from '../../../../core/util/error-message'
import { registerSecret } from '../mask'
import {
  ABSENT_RESPONSE,
  failedRead,
  failedWrite,
  hiddenMarker,
  marker,
  read,
  scopeRefusal,
  spec,
  writeOutcome,
} from '../port-support'
import {
  ExtPortError,
  type CallContext,
  type DbTime,
  type ExtHealthSink,
  type OutboundWrapper,
  type PortRead,
  type RawResponse,
  type WriteContext,
  type WriteOutcome,
} from '../types'
import { scanBlob, unallowed, type CredentialHit } from './credential-scan'
import { GitOps, SERVER_TRAILERS, gitFailure, trailerKeys } from './git-ops'
import type { CommitFilesRequest } from './git-host.port'
import type {
  ApprovalFacts,
  CommitFacts,
  CompareFacts,
  DiffFileFacts,
  ProtectedBranchFacts,
  CloneCredential,
  CloneCredentialRequest,
  GitHostPort,
  GitHostWriteOp,
  JobFacts,
  MrFacts,
  MrFilter,
  MrRef,
  NormalisedPush,
  PipelineFacts,
  PublishRequest,
  UnitBranchPush,
} from './git-host.port'

// GitHostPort over GitLab REST v4 (+ the backend's git for the two pushes). Bot identities only:
// a read token (gitlab-read) and a write token (gitlab-write, gitlab-git); no user-token write path
// (EXT §4.1 inv 1). Reworked from the old workflow/triggers real-gitlab port (merge refusal reading,
// approvals since last push) onto the PortRead / WriteOutcome contract.

export interface GitLabBotConfig {
  baseUrl: string
  readToken: string
  writeToken?: string
  botName: string
  botEmail: string
}

export function readGitLabBotConfig(
  env: Record<string, string | undefined>,
): GitLabBotConfig | null {
  const baseUrl = resolveGitLabBaseUrl(env, 'WORKFLOW_GITLAB_BASE_URL')
  const readToken = (env.EXT_GITLAB_READ_TOKEN ?? env.WORKFLOW_GITLAB_TOKEN)?.trim()
  if (!baseUrl || !readToken) return null
  const writeToken =
    (env.EXT_GITLAB_WRITE_TOKEN ?? env.HARNESS_GITLAB_WRITE_TOKEN)?.trim() || undefined
  return {
    baseUrl,
    readToken,
    ...(writeToken ? { writeToken } : {}),
    botName: env.EXT_GITLAB_BOT_NAME?.trim() || 'workbench-bot',
    botEmail: env.EXT_GITLAB_BOT_EMAIL?.trim() || 'workbench-bot@noreply.local',
  }
}

export interface GitHostDeps {
  pool: Queryable | null
  health: ExtHealthSink | null
  dbNow: () => Promise<DbTime>
  fetchFn?: (url: string, init?: RequestInit) => Promise<Response>
}

const UNIT_REF = /^agent\/.+/
const TREE_MAX_PAGES = 30
const REBASE_STATUSES = new Set(['conflict', 'need_rebase'])
const logger = new Logger('GitLabGitHost')

export class GitLabGitHost implements GitHostPort {
  private readonly reader?: GitLabHttpClient
  private readonly writer?: GitLabHttpClient
  private readonly ops?: GitOps

  constructor(
    cfg: GitLabBotConfig | null,
    private readonly w: OutboundWrapper,
    private readonly deps: GitHostDeps,
  ) {
    if (!cfg) return
    registerSecret(cfg.readToken)
    registerSecret(cfg.writeToken)
    const common = {
      baseUrl: cfg.baseUrl,
      maxAttempts: 1,
      ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
    }
    this.reader = new GitLabHttpClient({ ...common, token: cfg.readToken })
    if (cfg.writeToken) {
      this.writer = new GitLabHttpClient({ ...common, token: cfg.writeToken })
      this.ops = new GitOps({
        baseUrl: cfg.baseUrl,
        token: cfg.writeToken,
        botName: cfg.botName,
        botEmail: cfg.botEmail,
      })
    }
  }

  // ---------------------------------------------------------------- reads (gitlab-read)

  readMr(ref: MrRef, ctx: CallContext): Promise<PortRead<MrFacts>> {
    if (!this.reader) return Promise.resolve(unconfiguredRead('readMr'))
    return read(
      this.w,
      spec(
        'gitlab-read',
        'readMr',
        'read',
        async (signal) => {
          const h = await gitlabHttp(this.reader!, 'GET', mrPath(ref), signal)
          if (h.status === 404) return ABSENT_RESPONSE
          return okOr(h, () => toMr(ref.project, h.json))
        },
        `readMr:${ref.project}!${ref.iid}`,
      ),
      ctx,
    )
  }

  listMrs(project: string, filter: MrFilter, ctx: CallContext): Promise<PortRead<MrFacts[]>> {
    if (!this.reader) return Promise.resolve(unconfiguredRead('listMrs'))
    const query: GitLabQuery = {
      state: filter.state ?? 'opened',
      source_branch: filter.sourceBranch,
      target_branch: filter.targetBranch,
      updated_after: filter.updatedAfter,
    }
    return read(
      this.w,
      spec(
        'gitlab-read',
        'listMrs',
        'read',
        async (signal) => {
          const r = await this.pages(
            this.reader!,
            `${projPath(project)}/merge_requests`,
            query,
            signal,
          )
          return r.ok ? { ok: true, value: r.value.map((m) => toMr(project, m)) } : r
        },
        `listMrs:${project}:${JSON.stringify(query)}`,
      ),
      ctx,
    )
  }

  readPipelines(
    project: string,
    sel: { sha?: string; mrIid?: number; updatedAfter?: DbTime },
    ctx: CallContext,
  ): Promise<PortRead<PipelineFacts[]>> {
    if (!this.reader) return Promise.resolve(unconfiguredRead('readPipelines'))
    const path =
      sel.mrIid !== undefined
        ? `${projPath(project)}/merge_requests/${sel.mrIid}/pipelines`
        : `${projPath(project)}/pipelines`
    const query: GitLabQuery =
      sel.mrIid !== undefined
        ? {}
        : { sha: sel.sha, updated_after: sel.updatedAfter, order_by: 'id', sort: 'desc' }
    return read(
      this.w,
      spec(
        'gitlab-read',
        'readPipelines',
        'read',
        async (signal) => {
          const r = await this.pages(this.reader!, path, query, signal, 5)
          if (!r.ok) return r
          let rows = r.value.map(toPipeline)
          if (sel.mrIid !== undefined && sel.sha) rows = rows.filter((p) => p.sha === sel.sha)
          if (sel.mrIid !== undefined && sel.updatedAfter)
            rows = rows.filter((p) => p.updatedAt >= sel.updatedAfter!)
          return { ok: true, value: rows }
        },
        `readPipelines:${path}:${JSON.stringify(sel)}`,
      ),
      ctx,
    )
  }

  readJobs(project: string, pipelineId: number, ctx: CallContext): Promise<PortRead<JobFacts[]>> {
    if (!this.reader) return Promise.resolve(unconfiguredRead('readJobs'))
    return read(
      this.w,
      spec(
        'gitlab-read',
        'readJobs',
        'read',
        async (signal) => {
          const r = await this.pages(
            this.reader!,
            `${projPath(project)}/pipelines/${pipelineId}/jobs`,
            {},
            signal,
          )
          return r.ok ? { ok: true, value: r.value.map(toJob) } : r
        },
        `readJobs:${project}:${pipelineId}`,
      ),
      ctx,
    )
  }

  readApprovals(ref: MrRef, ctx: CallContext): Promise<PortRead<ApprovalFacts>> {
    if (!this.reader) return Promise.resolve(unconfiguredRead('readApprovals'))
    return read(
      this.w,
      spec(
        'gitlab-read',
        'readApprovals',
        'read',
        async (signal) => {
          const a = await gitlabHttp(this.reader!, 'GET', `${mrPath(ref)}/approvals`, signal)
          if (a.status === 404) return ABSENT_RESPONSE
          if (!ok(a)) return fail(a)
          const n = await gitlabHttp(this.reader!, 'GET', `${mrPath(ref)}/notes`, signal, {
            query: { sort: 'desc', order_by: 'created_at', per_page: 100 },
          })
          if (!ok(n)) return fail(n)
          const j = a.json as Record<string, unknown>
          const approvedBy = arr(j.approved_by)
            .map((x) => str((x as { user?: { username?: unknown } }).user?.username))
            .filter(Boolean)
          return {
            ok: true,
            value: {
              approved: j.approved === true,
              approvalsRequired: numOrZero(j.approvals_required),
              approvalsLeft: numOrZero(j.approvals_left),
              approvedBy,
              approvedSinceLastPush: approvedSinceLastPush(arr(n.json) as NoteRow[]),
            },
          }
        },
        `readApprovals:${ref.project}!${ref.iid}`,
      ),
      ctx,
    )
  }

  readBranch(
    project: string,
    branch: string,
    ctx: CallContext,
  ): Promise<PortRead<{ headSha: string }>> {
    if (!this.reader) return Promise.resolve(unconfiguredRead('readBranch'))
    return read(
      this.w,
      spec(
        'gitlab-read',
        'readBranch',
        'read',
        async (signal) => {
          const h = await gitlabHttp(
            this.reader!,
            'GET',
            `${projPath(project)}/repository/branches/${enc(branch)}`,
            signal,
          )
          if (h.status === 404) return ABSENT_RESPONSE
          return okOr(h, () => ({
            headSha: str((h.json as { commit?: { id?: unknown } }).commit?.id),
          }))
        },
        `readBranch:${project}:${branch}`,
      ),
      ctx,
    )
  }

  readFile(
    project: string,
    ref: string,
    path: string,
    maxBytes: number,
    ctx: CallContext,
  ): Promise<PortRead<string>> {
    if (!this.reader) return Promise.resolve(unconfiguredRead('readFile'))
    return read(
      this.w,
      spec(
        'gitlab-read',
        'readFile',
        'read',
        async (signal) => {
          const h = await gitlabHttp(
            this.reader!,
            'GET',
            `${projPath(project)}/repository/files/${enc(path)}`,
            signal,
            {
              query: { ref },
            },
          )
          if (h.status === 404) return ABSENT_RESPONSE
          if (!ok(h)) return fail(h)
          const j = h.json as { size?: unknown; content?: unknown; encoding?: unknown }
          if (numOrZero(j.size) > maxBytes) {
            throw new ExtPortError(
              'core/external:cut',
              `${path} is ${numOrZero(j.size)} bytes, over ${maxBytes}`,
            )
          }
          const content = str(j.content)
          return {
            ok: true,
            value:
              j.encoding === 'base64' ? Buffer.from(content, 'base64').toString('utf8') : content,
          }
        },
        `readFile:${project}:${ref}:${path}:${maxBytes}`,
      ),
      ctx,
    )
  }

  listTree(
    project: string,
    ref: string,
    opts: { maxDepth: number },
    ctx: CallContext,
  ): Promise<PortRead<{ paths: string[]; truncated: boolean }>> {
    if (!this.reader) return Promise.resolve(unconfiguredRead('listTree'))
    return read(
      this.w,
      spec(
        'gitlab-read',
        'listTree',
        'read',
        async (signal) => {
          const paths: string[] = []
          let page = 1
          for (let i = 0; i < TREE_MAX_PAGES; i++) {
            const h = await gitlabHttp(
              this.reader!,
              'GET',
              `${projPath(project)}/repository/tree`,
              signal,
              {
                query: { ref, recursive: true, per_page: 100, page },
              },
            )
            if (h.status === 404) return ABSENT_RESPONSE
            if (!ok(h)) return fail(h)
            for (const e of arr(h.json) as Array<{ type?: unknown; path?: unknown }>) {
              const p = str(e.path)
              if (e.type === 'blob' && p && p.split('/').length <= opts.maxDepth + 1) paths.push(p)
            }
            const next = Number(h.headers?.get?.('x-next-page') || 0)
            if (!next || next <= page) return { ok: true, value: { paths, truncated: false } }
            page = next
          }
          // ponytail: recursive listing capped at TREE_MAX_PAGES × 100 entries; the caller sees truncated.
          return { ok: true, value: { paths, truncated: true } }
        },
        `listTree:${project}:${ref}:${opts.maxDepth}`,
      ),
      ctx,
    )
  }

  compare(
    project: string,
    from: string,
    to: string,
    ctx: CallContext,
  ): Promise<PortRead<CompareFacts>> {
    if (!this.reader) return Promise.resolve(unconfiguredRead('compare'))
    return read(
      this.w,
      spec(
        'gitlab-read',
        'compare',
        'read',
        async (signal) => {
          let left = from
          if (!left) {
            const p = await gitlabHttp(this.reader!, 'GET', projPath(project), signal)
            if (p.status === 404) return ABSENT_RESPONSE
            if (!ok(p)) return fail(p)
            left = str((p.json as { default_branch?: unknown }).default_branch)
          }
          const mb = await gitlabHttp(
            this.reader!,
            'GET',
            `${projPath(project)}/repository/merge_base?refs[]=${enc(left)}&refs[]=${enc(to)}`,
            signal,
          )
          if (mb.status === 404 || mb.status === 400) return ABSENT_RESPONSE
          if (!ok(mb)) return fail(mb)
          const base = str((mb.json as { id?: unknown }).id)
          const c = await gitlabHttp(
            this.reader!,
            'GET',
            `${projPath(project)}/repository/compare`,
            signal,
            {
              query: { from: base, to, straight: true },
            },
          )
          if (!ok(c)) return fail(c)
          const j = c.json as {
            commit?: { id?: unknown }
            commits?: unknown
            diffs?: unknown
            compare_timeout?: unknown
          }
          if (j.compare_timeout === true)
            throw new ExtPortError(
              'core/external:cut',
              `compare ${base}...${to} timed out at GitLab`,
            )
          return {
            ok: true,
            value: {
              base,
              head: str(j.commit?.id) || to,
              files: arr(j.diffs).map(toDiffFile),
              commits: arr(j.commits).map(toCommit),
            },
          }
        },
        `compare:${project}:${from}:${to}`,
      ),
      ctx,
    )
  }

  discoverRepoCandidates(
    project: string,
    ticket: string,
    ctx: CallContext,
  ): Promise<PortRead<Array<{ repo: string; why: string }>>> {
    if (!this.reader) return Promise.resolve(unconfiguredRead('discoverRepoCandidates'))
    return read(
      this.w,
      spec(
        'gitlab-read',
        'discoverRepoCandidates',
        'read',
        async (signal) => {
          const out: Array<{ repo: string; why: string }> = []
          if (project) out.push({ repo: project, why: 'the repository named on the Run' })
          if (!ticket.trim()) return { ok: true, value: out }
          const h = await gitlabHttp(this.reader!, 'GET', '/search', signal, {
            query: { scope: 'merge_requests', search: ticket, per_page: 50 },
          })
          if (!ok(h)) return fail(h)
          const paths = new Map<number, string>()
          for (const mr of arr(h.json) as Array<{
            project_id?: unknown
            iid?: unknown
            title?: unknown
            references?: { full?: unknown }
          }>) {
            const id = numOrZero(mr.project_id)
            let path = paths.get(id)
            if (path === undefined) {
              const full = str(mr.references?.full)
              path = full.includes('!') ? full.slice(0, full.lastIndexOf('!')) : ''
              if (!path) {
                const p = await gitlabHttp(this.reader!, 'GET', `/projects/${id}`, signal)
                if (!ok(p)) continue
                path = str((p.json as { path_with_namespace?: unknown }).path_with_namespace)
              }
              paths.set(id, path)
            }
            if (!path || out.some((o) => o.repo === path)) continue
            out.push({
              repo: path,
              why: `MR !${numOrZero(mr.iid)} "${str(mr.title).slice(0, 80)}" mentions ${ticket}`,
            })
            if (out.length >= 20) break
          }
          return { ok: true, value: out }
        },
        `discover:${project}:${ticket}`,
      ),
      ctx,
    )
  }

  readMrActivity(
    ref: MrRef,
    ctx: CallContext,
  ): Promise<PortRead<{ lastPushAt: string | null; changedFiles: number }>> {
    if (!this.reader) return Promise.resolve(unconfiguredRead('readMrActivity'))
    return read(
      this.w,
      spec(
        'gitlab-read',
        'readMrActivity',
        'read',
        async (signal) => {
          const m = await gitlabHttp(this.reader!, 'GET', mrPath(ref), signal)
          if (m.status === 404) return ABSENT_RESPONSE
          if (!ok(m)) return fail(m)
          const n = await gitlabHttp(this.reader!, 'GET', `${mrPath(ref)}/notes`, signal, {
            query: { sort: 'desc', order_by: 'created_at', per_page: 100 },
          })
          if (!ok(n)) return fail(n)
          const push = (arr(n.json) as Array<NoteRow & { created_at?: unknown }>).find(
            (x) => x.system && /^added \d+ (?:new )?commits?\b/.test(x.body ?? ''),
          )
          return {
            ok: true,
            value: {
              lastPushAt: push ? str(push.created_at) || null : null,
              changedFiles:
                Number.parseInt(
                  str((m.json as { changes_count?: unknown }).changes_count) || '0',
                  10,
                ) || 0,
            },
          }
        },
        `mrActivity:${ref.project}!${ref.iid}`,
      ),
      ctx,
    )
  }

  readProtectedBranch(
    project: string,
    branch: string,
    ctx: CallContext,
  ): Promise<PortRead<ProtectedBranchFacts>> {
    if (!this.reader) return Promise.resolve(unconfiguredRead('readProtectedBranch'))
    return read(
      this.w,
      spec(
        'gitlab-read',
        'readProtectedBranch',
        'read',
        async (signal) => {
          const h = await gitlabHttp(
            this.reader!,
            'GET',
            `${projPath(project)}/protected_branches/${enc(branch)}`,
            signal,
          )
          if (h.status === 404) {
            return {
              ok: true,
              value: {
                branch,
                protected: false,
                pushAccess: [],
                mergeAccess: [],
                allowForcePush: true,
              },
            }
          }
          if (!ok(h)) return fail(h)
          const j = h.json as {
            push_access_levels?: unknown
            merge_access_levels?: unknown
            allow_force_push?: unknown
          }
          const levels = (v: unknown): string[] =>
            arr(v)
              .map((l) =>
                str((l as { access_level_description?: unknown }).access_level_description),
              )
              .filter(Boolean)
          return {
            ok: true,
            value: {
              branch,
              protected: true,
              pushAccess: levels(j.push_access_levels),
              mergeAccess: levels(j.merge_access_levels),
              allowForcePush: j.allow_force_push === true,
            },
          }
        },
        `protected:${project}:${branch}`,
      ),
      ctx,
    )
  }

  // ---------------------------------------------------------------- writes (gitlab-write)

  async publishMr(req: PublishRequest, w: WriteContext): Promise<WriteOutcome<MrRef>> {
    if (!this.writer) return unconfiguredWrite('publishMr')
    const refused = scopeRefusal<MrRef>(
      'gitlab-write',
      'publishMr',
      w,
      req.project,
      req.sourceBranch,
    )
    if (refused) return refused
    const mark = marker(w.idempotencyKey)
    return writeOutcome(
      await this.w.call(
        spec('gitlab-write', 'publishMr', 'write', async (signal) => {
          const h = await gitlabHttp(
            this.writer!,
            'POST',
            `${projPath(req.project)}/merge_requests`,
            signal,
            {
              body: {
                source_branch: req.sourceBranch,
                target_branch: req.targetBranch,
                title: req.draft ? `Draft: ${stripDraft(req.title)}` : req.title,
                description: `${req.description}\n\n${hiddenMarker(w.idempotencyKey)}`,
                remove_source_branch: false,
              },
            },
          )
          if (ok(h)) {
            return applied(
              { project: req.project, iid: numOrZero((h.json as { iid?: unknown }).iid) },
              false,
            )
          }
          if (h.status === 409 || h.status === 422) {
            // "Another open merge request already exists for this source branch": ours (marker) = applied.
            const existing = await this.findMrByMarker(req.project, req.sourceBranch, mark, signal)
            if (existing) return applied(existing, true)
            return refusedOf<MrRef>(h)
          }
          if (h.status === 400) return refusedOf<MrRef>(h)
          return fail(h)
        }),
        {
          correlation: w.correlation,
          ...(w.deadline ? { deadline: w.deadline } : {}),
          ...(w.signal ? { signal: w.signal } : {}),
        },
      ),
    )
  }

  async undraft(ref: MrRef, w: WriteContext): Promise<WriteOutcome<void>> {
    if (!this.writer) return unconfiguredWrite('undraft')
    const refused = scopeRefusal<void>('gitlab-write', 'undraft', w, ref.project)
    if (refused) return refused
    return writeOutcome(
      await this.w.call(
        spec('gitlab-write', 'undraft', 'write', async (signal) => {
          const cur = await gitlabHttp(this.writer!, 'GET', mrPath(ref), signal)
          if (!ok(cur)) return fail(cur)
          const mr = toMr(ref.project, cur.json)
          if (!mr.draft) return applied(undefined, true)
          const h = await gitlabHttp(this.writer!, 'PUT', mrPath(ref), signal, {
            body: { title: stripDraft(mr.title) },
          })
          if (ok(h)) return applied(undefined, false)
          if (
            h.status >= 400 &&
            h.status < 500 &&
            h.status !== 401 &&
            h.status !== 403 &&
            h.status !== 429
          )
            return refusedOf<void>(h)
          return fail(h)
        }),
        wctx(w),
      ),
    )
  }

  async merge(
    ref: MrRef,
    w: WriteContext & { expect: string; message?: string },
  ): Promise<WriteOutcome<{ mergeSha: string }>> {
    if (!this.writer) return unconfiguredWrite('merge')
    const refused = scopeRefusal<{ mergeSha: string }>('gitlab-write', 'merge', w, ref.project)
    if (refused) return refused
    return writeOutcome(
      await this.w.call(
        spec('gitlab-write', 'merge', 'write', async (signal) => {
          const h = await gitlabHttp(this.writer!, 'PUT', `${mrPath(ref)}/merge`, signal, {
            body: {
              sha: w.expect,
              ...(w.message
                ? { merge_commit_message: w.message, squash_commit_message: w.message }
                : {}),
            },
          })
          if (ok(h)) return applied({ mergeSha: mergeShaFromJson(h.json) }, false)
          if (![405, 406, 409, 422].includes(h.status)) return fail(h)
          const cur = await gitlabHttp(this.writer!, 'GET', mrPath(ref), signal)
          if (!ok(cur)) return fail(cur)
          const mr = toMr(ref.project, cur.json)
          if (mr.state === 'merged' && mr.headSha === w.expect)
            return applied({ mergeSha: mergeShaFromJson(cur.json) }, true)
          // GitLab's own guard: `sha` no longer the head → E3, not a failure.
          if (h.status === 409 || mr.headSha !== w.expect) {
            return {
              ok: true,
              value: { kind: 'version-mismatch', current: mr.headSha } as WriteOutcome<{
                mergeSha: string
              }>,
            }
          }
          const rebase = mr.hasConflicts || REBASE_STATUSES.has(mr.detailedMergeStatus ?? '')
          const why = `${refusalReason(h.status, h.text)}${mr.detailedMergeStatus ? ` (merge status: ${mr.detailedMergeStatus})` : ''}`
          return {
            ok: true,
            value: { kind: 'refused', verbatim: why, needsRebase: rebase } as WriteOutcome<{
              mergeSha: string
            }>,
          }
        }),
        wctx(w),
      ),
    )
  }

  async closeMr(ref: MrRef, w: WriteContext): Promise<WriteOutcome<void>> {
    if (!this.writer) return unconfiguredWrite('closeMr')
    const refused = scopeRefusal<void>('gitlab-write', 'closeMr', w, ref.project)
    if (refused) return refused
    return writeOutcome(
      await this.w.call(
        spec('gitlab-write', 'closeMr', 'write', async (signal) => {
          const cur = await gitlabHttp(this.writer!, 'GET', mrPath(ref), signal)
          if (!ok(cur)) return fail(cur)
          const mr = toMr(ref.project, cur.json)
          if (mr.state === 'closed') return applied(undefined, true)
          if (mr.state === 'merged') {
            return {
              ok: true,
              value: {
                kind: 'refused',
                verbatim: `!${ref.iid} is already merged`,
                needsRebase: false,
              } as WriteOutcome<void>,
            }
          }
          const h = await gitlabHttp(this.writer!, 'PUT', mrPath(ref), signal, {
            body: { state_event: 'close' },
          })
          if (ok(h)) return applied(undefined, false)
          if (h.status === 400 || h.status === 422 || h.status === 405) return refusedOf<void>(h)
          return fail(h)
        }),
        wctx(w),
      ),
    )
  }

  async updateMr(
    ref: MrRef,
    patch: { title?: string; description?: string },
    w: WriteContext,
  ): Promise<WriteOutcome<void>> {
    if (!this.writer) return unconfiguredWrite('updateMr')
    const refused = scopeRefusal<void>('gitlab-write', 'updateMr', w, ref.project)
    if (refused) return refused
    if (patch.title === undefined && patch.description === undefined) {
      return { kind: 'refused', verbatim: 'nothing to update', needsRebase: false }
    }
    return writeOutcome(
      await this.w.call(
        spec('gitlab-write', 'updateMr', 'write', async (signal) => {
          const cur = await gitlabHttp(this.writer!, 'GET', mrPath(ref), signal)
          if (!ok(cur)) return fail(cur)
          const mr = toMr(ref.project, cur.json)
          const same =
            (patch.title === undefined || mr.title === patch.title) &&
            (patch.description === undefined || mr.description === patch.description)
          if (same) return applied(undefined, true)
          const h = await gitlabHttp(this.writer!, 'PUT', mrPath(ref), signal, {
            body: {
              ...(patch.title !== undefined ? { title: patch.title } : {}),
              ...(patch.description !== undefined ? { description: patch.description } : {}),
            },
          })
          if (ok(h)) return applied(undefined, false)
          if (h.status === 400 || h.status === 422) return refusedOf<void>(h)
          return fail(h)
        }),
        wctx(w),
      ),
    )
  }

  async comment(
    ref: MrRef,
    body: string,
    w: WriteContext,
  ): Promise<WriteOutcome<{ noteId: number }>> {
    if (!this.writer) return unconfiguredWrite('comment')
    const refused = scopeRefusal<{ noteId: number }>('gitlab-write', 'comment', w, ref.project)
    if (refused) return refused
    return writeOutcome(
      await this.w.call(
        spec('gitlab-write', 'comment', 'write', async (signal) => {
          const h = await gitlabHttp(this.writer!, 'POST', `${mrPath(ref)}/notes`, signal, {
            body: { body: `${body}\n\n${hiddenMarker(w.idempotencyKey)}` },
          })
          if (ok(h)) return applied({ noteId: numOrZero((h.json as { id?: unknown }).id) }, false)
          if (h.status === 400 || h.status === 422) return refusedOf<{ noteId: number }>(h)
          return fail(h)
        }),
        wctx(w),
      ),
    )
  }

  async retryJob(
    project: string,
    jobId: number,
    w: WriteContext,
  ): Promise<WriteOutcome<{ newJobId: number }>> {
    if (!this.writer) return unconfiguredWrite('retryJob')
    const refused = scopeRefusal<{ newJobId: number }>('gitlab-write', 'retryJob', w, project)
    if (refused) return refused
    // Idempotent per job (CIO calls on every observation of a pipeline in `retry`): a newer job of the same name in
    // the pipeline means this job was already retried — answer that one instead of starting another.
    const done = await this.confirm({ kind: 'retryJob', project, jobId }, w)
    if (done.kind === 'content' && done.value.applied)
      return {
        kind: 'applied',
        value: done.value.value as { newJobId: number },
        confirmedByReadBack: true,
      }
    return writeOutcome(
      await this.w.call(
        spec('gitlab-write', 'retryJob', 'write', async (signal) => {
          const h = await gitlabHttp(
            this.writer!,
            'POST',
            `${projPath(project)}/jobs/${jobId}/retry`,
            signal,
          )
          if (ok(h)) return applied({ newJobId: numOrZero((h.json as { id?: unknown }).id) }, false)
          if (h.status === 400 || h.status === 422 || h.status === 405)
            return refusedOf<{ newJobId: number }>(h)
          return fail(h)
        }),
        wctx(w),
      ),
    )
  }

  async commitFiles(
    req: CommitFilesRequest,
    w: WriteContext,
  ): Promise<WriteOutcome<{ headSha: string }>> {
    if (!this.writer) return unconfiguredWrite('commitFiles')
    const refused = scopeRefusal<{ headSha: string }>(
      'gitlab-git',
      'commitFiles',
      w,
      req.project,
      req.branch,
    )
    if (refused) return refused
    if (Object.keys(req.files).length === 0)
      return { kind: 'refused', verbatim: 'no files to commit', needsRebase: false }
    return writeOutcome(
      await this.w.call(
        spec('gitlab-git', 'commitFiles', 'write', async (signal) => {
          const writer = this.writer!
          const b = await gitlabHttp(
            writer,
            'GET',
            `${projPath(req.project)}/repository/branches/${enc(req.branch)}`,
            signal,
          )
          if (b.status !== 404 && !ok(b)) return fail(b)
          const exists = b.status !== 404
          const base = exists ? req.branch : req.startBranch
          const actions: Array<{
            action: 'create' | 'update'
            file_path: string
            content: string
          }> = []
          for (const [path, content] of Object.entries(req.files)) {
            const f = await gitlabHttp(
              writer,
              'GET',
              `${projPath(req.project)}/repository/files/${enc(path)}`,
              signal,
              { query: { ref: base } },
            )
            if (f.status === 404) {
              actions.push({ action: 'create', file_path: path, content })
              continue
            }
            if (!ok(f)) return fail(f)
            const j = f.json as { content?: unknown; encoding?: unknown }
            const cur =
              j.encoding === 'base64'
                ? Buffer.from(str(j.content), 'base64').toString('utf8')
                : str(j.content)
            if (cur !== content) actions.push({ action: 'update', file_path: path, content })
          }
          if (actions.length === 0) {
            if (exists)
              return applied(
                { headSha: str((b.json as { commit?: { id?: unknown } }).commit?.id) },
                true,
              )
            // Content already on the start branch: the branch alone, so an MR has its source.
            const nb = await gitlabHttp(
              writer,
              'POST',
              `${projPath(req.project)}/repository/branches`,
              signal,
              {
                query: { branch: req.branch, ref: req.startBranch },
              },
            )
            if (ok(nb))
              return applied(
                { headSha: str((nb.json as { commit?: { id?: unknown } }).commit?.id) },
                false,
              )
            if (nb.status === 400) return refusedOf<{ headSha: string }>(nb)
            return fail(nb)
          }
          const h = await gitlabHttp(
            writer,
            'POST',
            `${projPath(req.project)}/repository/commits`,
            signal,
            {
              body: {
                branch: req.branch,
                ...(exists ? {} : { start_branch: req.startBranch }),
                commit_message: req.message,
                actions,
              },
            },
          )
          if (ok(h)) return applied({ headSha: str((h.json as { id?: unknown }).id) }, false)
          if (h.status === 400) return refusedOf<{ headSha: string }>(h)
          return fail(h)
        }),
        wctx(w),
      ),
    )
  }

  // ---------------------------------------------------------------- confirm reads (fresh)

  async confirm(
    op: GitHostWriteOp,
    w: WriteContext,
  ): Promise<PortRead<{ applied: boolean; value?: unknown }>> {
    const ctx: CallContext = { ...wctx(w), fresh: true }
    const mapped = async <T>(
      r: Promise<PortRead<T>>,
      f: (v: T | null) => { applied: boolean; value?: unknown },
    ) => {
      const x = await r
      if (x.kind === 'failed') return x
      return {
        kind: 'content' as const,
        value: f(x.kind === 'content' ? x.value : null),
        observedAt: x.kind === 'content' ? x.observedAt : await this.deps.dbNow(),
        fromCache: false,
      }
    }
    switch (op.kind) {
      case 'undraft':
        return mapped(this.readMr(op.ref, ctx), (m) => ({ applied: !!m && !m.draft }))
      case 'updateMr':
        return mapped(this.readMr(op.ref, ctx), (m) => ({
          applied:
            !!m &&
            (op.title === undefined || m.title === op.title) &&
            (op.description === undefined || m.description === op.description),
        }))
      case 'closeMr':
        return mapped(this.readMr(op.ref, ctx), (m) => ({ applied: !!m && m.state === 'closed' }))
      case 'merge':
        return mapped(this.readMr(op.ref, ctx), (m) =>
          m && m.state === 'merged'
            ? { applied: true, value: { mergeSha: m.mergeCommitSha ?? m.headSha } }
            : { applied: false },
        )
      case 'pushNormalised':
        return mapped(this.readBranch(op.project, op.toRef, ctx), (b) => ({
          applied: !!b && b.headSha === op.expectedSha,
          value: b ?? undefined,
        }))
      case 'pushUnitBranch':
        return mapped(this.readBranch(op.project, op.ref, ctx), (b) => ({
          applied: !!b && b.headSha === op.expectedHead,
          value: b ?? undefined,
        }))
      case 'publishMr': {
        if (!this.reader) return unconfiguredRead('confirm')
        const mark = marker(w.idempotencyKey)
        return read(
          this.w,
          spec('gitlab-read', 'confirm.publishMr', 'read', async (signal) => {
            const found = await this.findMrByMarker(op.project, op.sourceBranch, mark, signal)
            return { ok: true, value: found ? { applied: true, value: found } : { applied: false } }
          }),
          ctx,
        )
      }
      case 'comment': {
        if (!this.reader) return unconfiguredRead('confirm')
        const mark = marker(w.idempotencyKey)
        return read(
          this.w,
          spec('gitlab-read', 'confirm.comment', 'read', async (signal) => {
            const h = await gitlabHttp(this.reader!, 'GET', `${mrPath(op.ref)}/notes`, signal, {
              query: { sort: 'desc', order_by: 'created_at', per_page: 100 },
            })
            if (!ok(h)) return fail(h)
            const note = (arr(h.json) as NoteRow[]).find((n) => (n.body ?? '').includes(mark))
            return {
              ok: true,
              value: note
                ? { applied: true, value: { noteId: numOrZero(note.id) } }
                : { applied: false },
            }
          }),
          ctx,
        )
      }
      case 'retryJob': {
        if (!this.reader) return unconfiguredRead('confirm')
        return read(
          this.w,
          spec('gitlab-read', 'confirm.retryJob', 'read', async (signal) => {
            const j = await gitlabHttp(
              this.reader!,
              'GET',
              `${projPath(op.project)}/jobs/${op.jobId}`,
              signal,
            )
            if (!ok(j)) return fail(j)
            const job = j.json as { name?: unknown; pipeline?: { id?: unknown } }
            const r = await this.pages(
              this.reader!,
              `${projPath(op.project)}/pipelines/${numOrZero(job.pipeline?.id)}/jobs`,
              {},
              signal,
            )
            if (!r.ok) return r
            const newer = r.value
              .map(toJob)
              .find((x) => x.name === str(job.name) && x.id > op.jobId)
            return {
              ok: true,
              value: newer ? { applied: true, value: { newJobId: newer.id } } : { applied: false },
            }
          }),
          ctx,
        )
      }
    }
  }

  // ---------------------------------------------------------------- git pushes (gitlab-git)

  async pushNormalised(
    req: NormalisedPush,
    w: WriteContext,
  ): Promise<WriteOutcome<{ headSha: string }>> {
    const ops = this.ops
    if (!ops) return unconfiguredWrite('pushNormalised')
    const refused = scopeRefusal<{ headSha: string }>(
      'gitlab-git',
      'pushNormalised',
      w,
      req.project,
      req.toRef,
    )
    if (refused) return refused
    return ops.withScratch(async (dir) => {
      const prep = await this.w.call(
        spec('gitlab-git', 'pushNormalised.prepare', 'read', async (signal) => {
          try {
            const def = await ops.defaultBranch(dir, req.project, signal)
            await ops.git(
              dir,
              [
                'fetch',
                '-q',
                ops.remote(req.project),
                `+refs/heads/${req.fromRef}:refs/wb/from`,
                `+refs/heads/${def}:refs/wb/base`,
              ],
              { network: true, signal },
            )
            const base = (await ops.git(dir, ['merge-base', 'refs/wb/from', 'refs/wb/base'])).trim()
            const head = await ops.rewrite(dir, base, 'refs/wb/from', req.trailers)
            const remote = await ops.remoteHead(dir, req.project, req.toRef, signal)
            return { ok: true, value: { head, remote } }
          } catch (err) {
            if (err instanceof ExtPortError) throw err
            return gitFailure(err)
          }
        }),
        wctx(w),
      )
      if (!prep.ok) return { kind: 'failed', reason: prep.reason, evidence: prep.evidence }
      return this.leasePush(
        ops,
        dir,
        req.project,
        req.toRef,
        prep.value.head,
        prep.value.remote,
        w.expect ?? prep.value.remote,
        w,
      )
    })
  }

  async pushUnitBranch(
    req: UnitBranchPush,
    w: WriteContext,
  ): Promise<WriteOutcome<{ headSha: string }>> {
    const ops = this.ops
    if (!ops) return unconfiguredWrite('pushUnitBranch')
    const branch = req.ref.replace(/^refs\/heads\//, '')
    if (!UNIT_REF.test(branch)) {
      return failedWrite(
        'gitlab-git',
        'pushUnitBranch',
        'core/external:scope-rejected',
        `${req.ref} is not an agent/** ref`,
        { repo: req.project, ref: req.ref },
      )
    }
    const refused = scopeRefusal<{ headSha: string }>(
      'gitlab-git',
      'pushUnitBranch',
      w,
      req.project,
      branch,
    )
    if (refused) return refused
    const bytes =
      req.bundle instanceof Uint8Array
        ? req.bundle
        : new Uint8Array(await new Response(req.bundle).arrayBuffer())
    return ops.withScratch(async (dir) => {
      const prep = await this.w.call(
        spec('gitlab-git', 'pushUnitBranch.prepare', 'read', async (signal) => {
          try {
            const file = await ops.writeFile(dir, 'unit.bundle', bytes)
            const heads = (await ops.git(dir, ['bundle', 'list-heads', file]))
              .split('\n')
              .filter(Boolean)
              .map((l) => l.split(/\s+/)[1] ?? '')
            const bad = heads.filter((r) => !/^refs\/heads\/agent\/.+/.test(r))
            if (bad.length || !heads.includes(`refs/heads/${branch}`)) {
              throw new ExtPortError(
                'core/external:scope-rejected',
                `bundle refs must all be agent/** and include ${branch}; found ${heads.join(', ') || 'none'}`,
                { repo: req.project, ref: branch },
              )
            }
            const def = await ops.defaultBranch(dir, req.project, signal)
            const remote = await ops.remoteHead(dir, req.project, branch, signal)
            const want = [`+refs/heads/${def}:refs/remotes/origin/${def}`]
            if (remote) want.push(`+refs/heads/${branch}:refs/remotes/origin/${branch}`)
            await ops.git(
              dir,
              ['fetch', '-q', '--filter=blob:none', ops.remote(req.project), ...want],
              { network: true, signal },
            )
            try {
              await ops.git(dir, [
                'fetch',
                '-q',
                file,
                `+refs/heads/${branch}:refs/heads/${branch}`,
              ])
            } catch (err) {
              throw new ExtPortError(
                'core/external:malformed',
                `bundle does not apply: ${errorMessage(err).slice(0, 300)}`,
              )
            }
            const head = (await ops.git(dir, ['rev-parse', `refs/heads/${branch}`])).trim()
            const commits = (await ops.git(dir, ['rev-list', head, '--not', '--remotes=origin']))
              .split('\n')
              .filter(Boolean)
            const hits: CredentialHit[] = []
            for (const c of commits) {
              const msg = await ops.git(dir, ['log', '-1', '--format=%B', c])
              const reserved = trailerKeys(msg).filter((k) => SERVER_TRAILERS.includes(k))
              if (reserved.length) {
                return {
                  ok: true,
                  value: {
                    refusal: `commit ${c.slice(0, 12)} carries server-only trailer(s) ${reserved.join(', ')}`,
                  },
                }
              }
              for (const { path, blob } of await changedBlobs(ops, dir, c)) {
                hits.push(
                  ...scanBlob(
                    path,
                    await ops.git(dir, ['cat-file', 'blob', blob], { latin1: true }),
                  ),
                )
              }
            }
            return { ok: true, value: { head, remote, hits: unallowed(hits, req.allow) } }
          } catch (err) {
            if (err instanceof ExtPortError) throw err
            return gitFailure(err)
          }
        }),
        wctx(w),
      )
      if (!prep.ok) return { kind: 'failed', reason: prep.reason, evidence: prep.evidence }
      const v = prep.value as {
        head?: string
        remote?: string
        hits?: CredentialHit[]
        refusal?: string
      }
      if (v.refusal) return { kind: 'refused', verbatim: v.refusal, needsRebase: false }
      if (v.hits && v.hits.length) {
        const shown = v.hits.map((h) => ({ path: h.path, pattern: h.pattern }))
        void this.deps.health?.raise('security', 'credential-in-bundle', {
          project: req.project,
          ref: branch,
          hits: shown,
        })
        return failedWrite(
          'gitlab-git',
          'pushUnitBranch',
          'core/external:credential-in-bundle',
          `credential-shaped content in ${shown.length} place(s)`,
          { repo: req.project, ref: branch, hits: v.hits },
        )
      }
      return this.leasePush(ops, dir, req.project, branch, v.head!, v.remote!, req.expectHead, w)
    })
  }

  private async leasePush(
    ops: GitOps,
    dir: string,
    project: string,
    branch: string,
    head: string,
    remote: string,
    expect: string,
    w: WriteContext,
  ): Promise<WriteOutcome<{ headSha: string }>> {
    if (remote === head)
      return { kind: 'applied', value: { headSha: head }, confirmedByReadBack: true }
    if (remote !== expect) return { kind: 'version-mismatch', current: remote }
    return writeOutcome(
      await this.w.call(
        spec('gitlab-git', 'push', 'write', async (signal) => {
          try {
            const r = await ops.push(dir, project, head, branch, expect, signal)
            if (r === 'pushed') return applied({ headSha: head }, false)
            const now = await ops.remoteHead(dir, project, branch, signal)
            if (now === head) return applied({ headSha: head }, true)
            return {
              ok: true,
              value: { kind: 'version-mismatch', current: now } as WriteOutcome<{
                headSha: string
              }>,
            }
          } catch (err) {
            if (err instanceof ExtPortError) throw err
            return gitFailure(err)
          }
        }),
        wctx(w),
      ),
    )
  }

  // ---------------------------------------------------------------- clone credentials (D-13.1)

  async issueCloneCredential(
    req: CloneCredentialRequest,
    ctx: CallContext,
  ): Promise<WriteOutcome<CloneCredential>> {
    if (!this.writer || !this.deps.pool) return unconfiguredWrite('issueCloneCredential')
    const pool = this.deps.pool
    const now = await this.deps.dbNow()
    const expiresAt = new Date(
      Date.parse(now) + (req.durationBudgetS + (req.graceS ?? 900)) * 1000,
    ).toISOString() as DbTime
    const name = `wb-${req.attemptId}`
    const r = await this.w.call(
      spec('gitlab-write', 'issueCloneCredential', 'write', async (signal) => {
        const base = `${projPath(req.project)}/deploy_tokens`
        // Idempotent by name: a token of this name from a lost answer cannot be read back, so revoke it.
        const list = await gitlabHttp(this.writer!, 'GET', base, signal, {
          query: { active: true, per_page: 100 },
        })
        if (list.status === 403)
          throw new ExtPortError(
            'core/external:scope-rejected',
            `bot may not manage deploy tokens on ${req.project} (needs Maintainer)`,
            { repo: req.project },
          )
        if (!ok(list)) return fail(list)
        for (const t of arr(list.json) as Array<{ id?: unknown; name?: unknown }>) {
          if (t.name === name)
            await gitlabHttp(this.writer!, 'DELETE', `${base}/${numOrZero(t.id)}`, signal)
        }
        const h = await gitlabHttp(this.writer!, 'POST', base, signal, {
          body: { name, username: name, scopes: ['read_repository'], expires_at: expiresAt },
        })
        if (h.status === 403)
          throw new ExtPortError(
            'core/external:scope-rejected',
            `bot may not create deploy tokens on ${req.project} (needs Maintainer)`,
            { repo: req.project },
          )
        if (!ok(h)) return fail(h)
        const j = h.json as { id?: unknown; token?: unknown; username?: unknown }
        return {
          ok: true,
          value: { id: numOrZero(j.id), token: str(j.token), username: str(j.username) || name },
        }
      }),
      ctx,
    )
    if (!r.ok)
      return r.maybeApplied
        ? { kind: 'unknown', evidence: r.evidence }
        : { kind: 'failed', reason: r.reason, evidence: r.evidence }
    registerSecret(r.value.token)
    const row = await pool.query<{ id: string }>(
      `insert into clone_credential_grant (attempt_id, run_id, project, gitlab_token_id, expires_at, state)
       values ($1, $2, $3, $4, $5, 'issued') returning id`,
      [req.attemptId, req.runId, req.project, r.value.id, expiresAt],
    )
    return {
      kind: 'applied',
      value: {
        grantId: row.rows[0].id,
        username: r.value.username,
        token: r.value.token,
        scopes: ['read_repository'],
        project: req.project,
        expiresAt,
      },
      confirmedByReadBack: false,
    }
  }

  async revokeCloneCredentials(
    sel: { attemptId: string } | { runId: string },
    ctx: CallContext,
  ): Promise<{ revoked: number; pending: number }> {
    if (!this.deps.pool) return { revoked: 0, pending: 0 }
    const [col, val] = 'attemptId' in sel ? ['attempt_id', sel.attemptId] : ['run_id', sel.runId]
    const rows = await this.deps.pool.query<GrantRow>(
      `select id, project, gitlab_token_id from clone_credential_grant
        where ${col} = $1 and state in ('issued','revokePending')`,
      [val],
    )
    return this.revokeRows(rows.rows, ctx)
  }

  // Each drain tick: retry revokePending grants, expire the ones GitLab already expired, and alert
  // on grants pending revocation for more than an hour (clone-revoke-pending, EXT §8).
  async sweepCloneGrants(
    ctx: CallContext,
  ): Promise<{ revoked: number; pending: number; expired: number }> {
    const pool = this.deps.pool
    if (!pool) return { revoked: 0, pending: 0, expired: 0 }
    const expired = await pool.query(
      `update clone_credential_grant set state = 'expired' where state in ('issued','revokePending') and expires_at < now()`,
    )
    const rows = await pool.query<GrantRow>(
      `select id, project, gitlab_token_id from clone_credential_grant where state = 'revokePending'`,
    )
    const r = await this.revokeRows(rows.rows, ctx)
    const stale = await pool.query<{ n: string }>(
      `select count(*) as n from clone_credential_grant where state = 'revokePending' and created_at < now() - interval '1 hour'`,
    )
    const n = Number(stale.rows[0]?.n ?? 0)
    if (n > 0) void this.deps.health?.raise('clone-grants', 'clone-revoke-pending', { count: n })
    else void this.deps.health?.recover('clone-grants', 'clone-revoke-pending')
    return { ...r, expired: expired.rowCount ?? 0 }
  }

  private async revokeRows(
    rows: GrantRow[],
    ctx: CallContext,
  ): Promise<{ revoked: number; pending: number }> {
    let revoked = 0
    let pending = 0
    for (const g of rows) {
      const ok2 = this.writer
        ? await this.w.call(
            spec('gitlab-write', 'revokeCloneCredential', 'write', async (signal) => {
              const h = await gitlabHttp(
                this.writer!,
                'DELETE',
                `${projPath(g.project)}/deploy_tokens/${g.gitlab_token_id}`,
                signal,
              )
              return ok(h) || h.status === 404 ? { ok: true, value: true } : fail(h)
            }),
            ctx,
          )
        : { ok: false as const }
      if (ok2.ok) {
        revoked++
        await this.deps.pool!.query(
          `update clone_credential_grant set state = 'revoked', revoked_at = now() where id = $1`,
          [g.id],
        )
      } else {
        pending++
        await this.deps.pool!.query(
          `update clone_credential_grant set state = 'revokePending' where id = $1 and state = 'issued'`,
          [g.id],
        )
      }
    }
    return { revoked, pending }
  }

  // ---------------------------------------------------------------- transport

  private async pages(
    client: GitLabHttpClient,
    path: string,
    query: GitLabQuery,
    signal: AbortSignal,
    maxPages = 20,
  ): Promise<RawResponse<unknown[]>> {
    const items: unknown[] = []
    let page = 1
    for (let i = 0; i < maxPages; i++) {
      const h = await gitlabHttp(client, 'GET', path, signal, {
        query: { ...query, per_page: 100, page },
      })
      if (!ok(h)) return fail(h)
      if (!Array.isArray(h.json))
        throw new ExtPortError('core/external:malformed', `GET ${path}: expected a JSON array`)
      items.push(...(h.json as unknown[]))
      const next = Number(h.headers?.get?.('x-next-page') || 0)
      if (!next || next <= page) return { ok: true, value: items }
      page = next
    }
    logger.warn(`GET ${path}: stopped at ${maxPages} pages`)
    throw new ExtPortError('core/external:cut', `GET ${path}: more than ${maxPages} pages`)
  }

  private async findMrByMarker(
    project: string,
    sourceBranch: string,
    mark: string,
    signal: AbortSignal,
  ): Promise<MrRef | null> {
    const client = this.reader ?? this.writer!
    const r = await this.pages(
      client,
      `${projPath(project)}/merge_requests`,
      { state: 'all', source_branch: sourceBranch },
      signal,
      3,
    )
    if (!r.ok) throw new Error(`listing merge requests of ${project} failed: HTTP ${r.status}`)
    const mr = (r.value as Array<{ iid?: unknown; description?: unknown }>).find((m) =>
      str(m.description).includes(mark),
    )
    return mr ? { project, iid: numOrZero(mr.iid) } : null
  }
}

// ---------------------------------------------------------------- helpers

interface GrantRow {
  id: string
  project: string
  gitlab_token_id: string
}

interface NoteRow {
  id?: unknown
  system?: boolean
  body?: string
  author?: { username?: string }
}

async function changedBlobs(
  ops: GitOps,
  dir: string,
  commit: string,
): Promise<Array<{ path: string; blob: string }>> {
  const out = await ops.git(dir, [
    'diff-tree',
    '-r',
    '--root',
    '--no-commit-id',
    '-z',
    '-m',
    '--first-parent',
    '--diff-filter=AMCR',
    commit,
  ])
  const parts = out.split('\0')
  const res: Array<{ path: string; blob: string }> = []
  for (let i = 0; i < parts.length; i++) {
    const meta = parts[i]
    if (!meta.startsWith(':')) continue
    const f = meta.slice(1).split(' ')
    const status = f[4] ?? ''
    const blob = f[3] ?? ''
    const path = /^[CR]/.test(status) ? parts[i + 2] : parts[i + 1]
    i += /^[CR]/.test(status) ? 2 : 1
    if (path && blob && !/^0+$/.test(blob) && f[1] !== '160000') res.push({ path, blob })
  }
  return res
}

function toDiffFile(json: unknown): DiffFileFacts {
  const j = (json ?? {}) as Record<string, unknown>
  const patch = str(j.diff)
  let added = 0
  let removed = 0
  for (const line of patch.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) added++
    else if (line.startsWith('-') && !line.startsWith('---')) removed++
  }
  const status: DiffFileFacts['status'] =
    j.new_file === true
      ? 'added'
      : j.deleted_file === true
        ? 'deleted'
        : j.renamed_file === true
          ? 'renamed'
          : 'modified'
  const path = str(j.new_path) || str(j.old_path)
  return {
    path,
    ...(status === 'renamed' ? { oldPath: str(j.old_path) } : {}),
    status,
    added,
    removed,
    ...(patch && j.collapsed !== true && j.too_large !== true ? { patch } : {}),
  }
}

function toCommit(json: unknown): CommitFacts {
  const j = (json ?? {}) as Record<string, unknown>
  const message = str(j.message)
  const [subject, ...rest] = message.split('\n')
  const trailers: Record<string, string> = {}
  const paras = message.trimEnd().split(/\n\s*\n/)
  if (paras.length > 1) {
    for (const line of (paras[paras.length - 1] ?? '').split('\n')) {
      const m = /^([A-Za-z][A-Za-z0-9-]*):\s*(.*)$/.exec(line)
      if (m) trailers[m[1]] = m[2]
    }
  }
  return {
    sha: str(j.id),
    subject: subject ?? str(j.title),
    body: rest.join('\n').trim(),
    trailers,
  }
}

function wctx(w: WriteContext): CallContext {
  return {
    correlation: w.correlation,
    ...(w.deadline ? { deadline: w.deadline } : {}),
    ...(w.signal ? { signal: w.signal } : {}),
  }
}

function applied<T>(value: T, confirmed: boolean): RawResponse<WriteOutcome<T>> {
  return { ok: true, value: { kind: 'applied', value, confirmedByReadBack: confirmed } }
}

function refusedOf<T>(h: Http): RawResponse<WriteOutcome<T>> {
  return {
    ok: true,
    value: { kind: 'refused', verbatim: refusalReason(h.status, h.text), needsRebase: false },
  }
}

function okOr<T>(h: Http, f: () => T): RawResponse<T> {
  return ok(h) ? { ok: true, value: f() } : fail(h)
}

function unconfiguredRead<T>(op: string): PortRead<T> {
  return failedRead(
    'gitlab-read',
    op,
    'core/plugin-host:port-unconfigured',
    'GitLab bot credentials are not configured',
  )
}

function unconfiguredWrite<T>(op: string): WriteOutcome<T> {
  return failedWrite(
    'gitlab-write',
    op,
    'core/plugin-host:port-unconfigured',
    'GitLab bot write credentials are not configured',
  )
}

const enc = encodeURIComponent
const projPath = (p: string): string => `/projects/${enc(p)}`
const mrPath = (r: MrRef): string => `${projPath(r.project)}/merge_requests/${r.iid}`
const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const numOrZero = (v: unknown): number => (typeof v === 'number' ? v : Number(v) || 0)
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])

function stripDraft(title: string): string {
  return title.replace(/^\s*(\[draft\]|\(draft\)|draft:|draft\s*-?)\s*/i, '')
}

function mergeShaFromJson(json: unknown): string {
  const j = json as { merge_commit_sha?: unknown; squash_commit_sha?: unknown; sha?: unknown }
  return str(j.merge_commit_sha) || str(j.squash_commit_sha) || str(j.sha)
}

function toMr(project: string, json: unknown): MrFacts {
  const j = (json ?? {}) as Record<string, unknown>
  return {
    project,
    iid: numOrZero(j.iid),
    title: str(j.title),
    description: str(j.description),
    state: str(j.state),
    draft: j.draft === true || j.work_in_progress === true,
    sourceBranch: str(j.source_branch),
    targetBranch: str(j.target_branch),
    headSha: str(j.sha),
    mergeCommitSha: str(j.merge_commit_sha) || str(j.squash_commit_sha) || null,
    detailedMergeStatus: str(j.detailed_merge_status) || null,
    hasConflicts: j.has_conflicts === true,
    author: str((j.author as { username?: unknown } | undefined)?.username) || null,
    webUrl: str(j.web_url),
    updatedAt: str(j.updated_at),
  }
}

function toPipeline(json: unknown): PipelineFacts {
  const j = (json ?? {}) as Record<string, unknown>
  return {
    id: numOrZero(j.id),
    sha: str(j.sha),
    ref: str(j.ref),
    status: str(j.status),
    source: str(j.source) || null,
    createdAt: str(j.created_at),
    updatedAt: str(j.updated_at),
    webUrl: str(j.web_url),
  }
}

function toJob(json: unknown): JobFacts {
  const j = (json ?? {}) as Record<string, unknown>
  return {
    id: numOrZero(j.id),
    name: str(j.name),
    stage: str(j.stage),
    status: str(j.status),
    failureReason: str(j.failure_reason) || null,
    allowFailure: j.allow_failure === true,
    startedAt: str(j.started_at) || null,
    finishedAt: str(j.finished_at) || null,
    webUrl: str(j.web_url),
  }
}

// Approvals given after the last push (old real-gitlab port, notes newest first).
export function approvedSinceLastPush(notes: readonly NoteRow[]): string[] {
  const decided = new Set<string>()
  const approved: string[] = []
  for (const note of notes) {
    if (!note.system) continue
    const body = note.body ?? ''
    if (/^added \d+ (?:new )?commits?\b/.test(body)) break
    const who = note.author?.username
    if (!who || decided.has(who)) continue
    if (body.startsWith('approved this merge request')) {
      decided.add(who)
      approved.push(who)
    } else if (body.startsWith('unapproved this merge request')) {
      decided.add(who)
    }
  }
  return approved
}
