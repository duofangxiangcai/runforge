import { sha256Hex } from '../../../../core/util/sha256'
import { GitLabHttpClient } from '../../../../core/gitlab/gitlab-http-client'
import { resolveGitLabBaseUrl } from '../../../../core/gitlab/gitlab-base-url'
import { registerSecret } from '../mask'
import {
  ABSENT,
  ABSENT_RESPONSE,
  failedRead,
  failedWrite,
  read,
  spec,
  writeOutcome,
} from '../port-support'
import type {
  CallContext,
  OutboundWrapper,
  PortRead,
  RawResponse,
  WriteContext,
  WriteOutcome,
} from '../types'
import type { Queryable } from '../../../../engine/shell'

// WikiPort (EXT §2.3) over GitLab project wikis. A page is addressed `<wiki project path>:<slug>`
// (e.g. `workbench-demo/general-wiki:guidelines/review`). GitLab's wiki REST API carries no page version,
// so the revision is the content hash `sha256:<hex>`; `write` takes the WHOLE new page content as
// `patch` and confirms by that hash.

export interface WikiPage {
  page: string
  title: string
  content: string
  format: string
  revision: string
}

export interface WikiHit {
  page: string
  title: string
  excerpt: string
}

export type WikiWriteOp =
  | { kind: 'write'; page: string; content: string }
  | { kind: 'delete'; page: string }

export interface WikiPort {
  read(page: string, ctx: CallContext): Promise<PortRead<WikiPage>>
  search(q: string, limit: number, ctx: CallContext): Promise<PortRead<WikiHit[]>>
  write(
    page: string,
    patch: string,
    w: WriteContext & { expect: string; authorizationId: string },
  ): Promise<WriteOutcome<{ revision: string }>>
  // Removes a page whose current revision is `expect`; an already missing page is applied (idempotent).
  deletePage(
    page: string,
    w: WriteContext & { expect: string; authorizationId: string },
  ): Promise<WriteOutcome<{ revision: string }>>
  confirm(
    op: WikiWriteOp,
    w: WriteContext,
  ): Promise<PortRead<{ applied: boolean; value?: unknown }>>
}

export const WIKI_PORT = Symbol('WIKI_PORT')

export interface WikiConfig {
  baseUrl: string
  token: string // bot token with api scope on every listed wiki project
  wikis: string[]
}

export function readWikiConfig(env: Record<string, string | undefined>): WikiConfig | null {
  const baseUrl = resolveGitLabBaseUrl(env, 'KB_GITLAB_BASE_URL')
  const token = (env.EXT_WIKI_TOKEN ?? env.EXT_GITLAB_WRITE_TOKEN)?.trim()
  const wikis = (env.EXT_WIKIS ?? env.KB_GITLAB_WIKIS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (!baseUrl || !token || wikis.length === 0) return null
  return { baseUrl, token, wikis }
}

export const revisionOf = (content: string): string => `sha256:${sha256Hex(content)}`

export function parsePage(page: string): { wiki: string; slug: string } | null {
  const i = page.indexOf(':')
  if (i <= 0 || i === page.length - 1) return null
  return { wiki: page.slice(0, i), slug: page.slice(i + 1) }
}

export class GitLabWikiPort implements WikiPort {
  private readonly client?: GitLabHttpClient

  constructor(
    private readonly cfg: WikiConfig | null,
    private readonly w: OutboundWrapper,
    private readonly pool: Queryable | null,
    fetchFn?: ConstructorParameters<typeof GitLabHttpClient>[0]['fetchFn'],
  ) {
    if (!cfg) return
    registerSecret(cfg.token)
    this.client = new GitLabHttpClient({
      baseUrl: cfg.baseUrl,
      token: cfg.token,
      maxAttempts: 1,
      ...(fetchFn ? { fetchFn } : {}),
    })
  }

  read(page: string, ctx: CallContext): Promise<PortRead<WikiPage>> {
    const at = this.locate(page)
    if (typeof at === 'string')
      return Promise.resolve(failedRead('wiki', 'read', 'core/plugin-host:port-unconfigured', at))
    return read(
      this.w,
      spec('wiki', 'read', 'read', (signal) => this.fetchPage(page, at, signal), `read:${page}`),
      ctx,
    )
  }

  search(q: string, limit: number, ctx: CallContext): Promise<PortRead<WikiHit[]>> {
    if (!this.client)
      return Promise.resolve(
        failedRead('wiki', 'search', 'core/plugin-host:port-unconfigured', 'no wiki configured'),
      )
    return read(
      this.w,
      spec(
        'wiki',
        'search',
        'read',
        async (signal) => {
          const hits: WikiHit[] = []
          for (const wiki of this.cfg!.wikis) {
            const res = await this.client!.request(
              'GET',
              `/projects/${encodeURIComponent(wiki)}/search`,
              {
                query: { scope: 'wiki_blobs', search: q, per_page: Math.min(limit, 100) },
                signal,
              },
            )
            if (res.status < 200 || res.status >= 300)
              return { ok: false, status: res.status, error: res.text.slice(0, 300) }
            for (const h of JSON.parse(res.text || '[]') as Array<{
              path?: string
              filename?: string
              data?: string
            }>) {
              const slug = (h.path ?? h.filename ?? '').replace(/\.[a-z]+$/i, '')
              hits.push({
                page: `${wiki}:${slug}`,
                title: slug.split('/').pop() ?? slug,
                excerpt: h.data ?? '',
              })
            }
            if (hits.length >= limit) break
          }
          return { ok: true, value: hits.slice(0, limit) }
        },
        `search:${q}:${limit}`,
      ),
      ctx,
    )
  }

  async write(
    page: string,
    patch: string,
    w: WriteContext & { expect: string; authorizationId: string },
  ): Promise<WriteOutcome<{ revision: string }>> {
    const at = this.locate(page)
    if (typeof at === 'string')
      return failedWrite('wiki', 'write', 'core/plugin-host:port-unconfigured', at)
    if (!this.pool)
      return failedWrite('wiki', 'write', 'core/plugin-host:port-unconfigured', 'no database')
    if (!this.cfg!.wikis.includes(at.wiki)) {
      return failedWrite(
        'wiki',
        'write',
        'core/external:scope-rejected',
        `${at.wiki} is not a configured wiki`,
        { repo: at.wiki },
      )
    }
    // K-380: the authorisation is the effect_execution id of the try; valid only while that row is
    // inFlight for the same idem_key, and consumed once by the write it authorised.
    const auth = await this.authorize(w.authorizationId, w.idempotencyKey, page)
    if (auth === 'consumed-same') {
      return { kind: 'applied', value: { revision: revisionOf(patch) }, confirmedByReadBack: false }
    }
    if (auth !== 'ok') return failedWrite('wiki', 'write', 'core/external:scope-rejected', auth)
    const revision = revisionOf(patch)
    const out = writeOutcome(
      await this.w.call(
        spec('wiki', 'write', 'write', async (signal) => {
          const cur = await this.fetchPage(page, at, signal)
          if (!cur.ok) return cur
          const exists = cur.value !== ABSENT
          const currentRev = exists ? (cur.value as WikiPage).revision : ''
          if (currentRev === revision) return applied(revision, true)
          if (currentRev !== w.expect)
            return {
              ok: true,
              value: { kind: 'version-mismatch', current: currentRev } as WriteOutcome<{
                revision: string
              }>,
            }
          // ponytail: read-compare-write, not atomic (GitLab's wiki API has no expected-version field);
          // a concurrent human edit in the window is overwritten. Upgrade: write through the wiki's git.
          const base = `/projects/${encodeURIComponent(at.wiki)}/wikis`
          const res = exists
            ? await this.client!.request('PUT', `${base}/${encodeURIComponent(at.slug)}`, {
                body: { content: patch, format: 'markdown' },
                signal,
              })
            : await this.client!.request('POST', base, {
                body: { title: at.slug, content: patch, format: 'markdown' },
                signal,
              })
          if (res.status >= 200 && res.status < 300) return applied(revision, false)
          if (res.status === 400 || res.status === 422) {
            return {
              ok: true,
              value: {
                kind: 'refused',
                verbatim: res.text.slice(0, 300),
                needsRebase: false,
              } as WriteOutcome<{ revision: string }>,
            }
          }
          return { ok: false, status: res.status, error: res.text.slice(0, 300) }
        }),
        {
          correlation: w.correlation,
          ...(w.signal ? { signal: w.signal } : {}),
          ...(w.deadline ? { deadline: w.deadline } : {}),
        },
      ),
    )
    if (out.kind === 'applied') {
      await this.pool.query(
        `insert into wiki_authorization (authorization_id, idem_key, page, revision) values ($1, $2, $3, $4)
         on conflict (authorization_id, page) do nothing`,
        [w.authorizationId, w.idempotencyKey, page, revision],
      )
    }
    return out
  }

  async deletePage(
    page: string,
    w: WriteContext & { expect: string; authorizationId: string },
  ): Promise<WriteOutcome<{ revision: string }>> {
    const at = this.locate(page)
    if (typeof at === 'string')
      return failedWrite('wiki', 'deletePage', 'core/plugin-host:port-unconfigured', at)
    if (!this.pool)
      return failedWrite('wiki', 'deletePage', 'core/plugin-host:port-unconfigured', 'no database')
    if (!this.cfg!.wikis.includes(at.wiki)) {
      return failedWrite(
        'wiki',
        'deletePage',
        'core/external:scope-rejected',
        `${at.wiki} is not a configured wiki`,
        { repo: at.wiki },
      )
    }
    const auth = await this.authorize(w.authorizationId, w.idempotencyKey, page)
    if (auth === 'consumed-same')
      return { kind: 'applied', value: { revision: '' }, confirmedByReadBack: false }
    if (auth !== 'ok')
      return failedWrite('wiki', 'deletePage', 'core/external:scope-rejected', auth)
    const out = writeOutcome(
      await this.w.call(
        spec('wiki', 'deletePage', 'write', async (signal) => {
          const cur = await this.fetchPage(page, at, signal)
          if (!cur.ok) return cur
          if (cur.value === ABSENT) return applied('', true)
          const currentRev = (cur.value as WikiPage).revision
          if (currentRev !== w.expect)
            return {
              ok: true,
              value: { kind: 'version-mismatch', current: currentRev } as WriteOutcome<{
                revision: string
              }>,
            }
          // ponytail: read-compare-delete, not atomic (same limit as write).
          const res = await this.client!.request(
            'DELETE',
            `/projects/${encodeURIComponent(at.wiki)}/wikis/${encodeURIComponent(at.slug)}`,
            { signal },
          )
          if ((res.status >= 200 && res.status < 300) || res.status === 404)
            return applied('', false)
          if (res.status === 400 || res.status === 403 || res.status === 422) {
            return {
              ok: true,
              value: {
                kind: 'refused',
                verbatim: res.text.slice(0, 300),
                needsRebase: false,
              } as WriteOutcome<{ revision: string }>,
            }
          }
          return { ok: false, status: res.status, error: res.text.slice(0, 300) }
        }),
        {
          correlation: w.correlation,
          ...(w.signal ? { signal: w.signal } : {}),
          ...(w.deadline ? { deadline: w.deadline } : {}),
        },
      ),
    )
    if (out.kind === 'applied') {
      await this.pool.query(
        `insert into wiki_authorization (authorization_id, idem_key, page, revision) values ($1, $2, $3, '')
         on conflict (authorization_id, page) do nothing`,
        [w.authorizationId, w.idempotencyKey, page],
      )
    }
    return out
  }

  confirm(
    op: WikiWriteOp,
    w: WriteContext,
  ): Promise<PortRead<{ applied: boolean; value?: unknown }>> {
    const at = this.locate(op.page)
    if (typeof at === 'string')
      return Promise.resolve(
        failedRead('wiki', 'confirm', 'core/plugin-host:port-unconfigured', at),
      )
    const want = op.kind === 'delete' ? '' : revisionOf(op.content)
    return read(
      this.w,
      spec('wiki', 'confirm', 'read', async (signal) => {
        const cur = await this.fetchPage(op.page, at, signal)
        if (!cur.ok) return cur
        const rev = cur.value === ABSENT ? '' : (cur.value as WikiPage).revision
        return {
          ok: true,
          value: rev === want ? { applied: true, value: { revision: rev } } : { applied: false },
        }
      }),
      { correlation: w.correlation, fresh: true },
    )
  }

  private locate(page: string): { wiki: string; slug: string } | string {
    if (!this.client) return 'no wiki configured'
    return parsePage(page) ?? `"${page}" is not <wiki>:<slug>`
  }

  private async fetchPage(
    page: string,
    at: { wiki: string; slug: string },
    signal: AbortSignal,
  ): Promise<RawResponse<WikiPage | typeof ABSENT>> {
    const res = await this.client!.request(
      'GET',
      `/projects/${encodeURIComponent(at.wiki)}/wikis/${encodeURIComponent(at.slug)}`,
      { signal },
    )
    if (res.status === 404) return ABSENT_RESPONSE
    if (res.status < 200 || res.status >= 300)
      return { ok: false, status: res.status, error: res.text.slice(0, 300) }
    const j = JSON.parse(res.text) as { title?: string; content?: string; format?: string }
    const content = j.content ?? ''
    return {
      ok: true,
      value: {
        page,
        title: j.title ?? at.slug,
        content,
        format: j.format ?? 'markdown',
        revision: revisionOf(content),
      },
    }
  }

  // One authorisation per effect execution, consumed once per page: a doc change that writes several
  // pages is still one Effect (K-380), and a retried page is answered from the consumed row.
  private async authorize(
    id: string,
    idemKey: string,
    page: string,
  ): Promise<'ok' | 'consumed-same' | string> {
    if (!/^\d+$/.test(id)) return `authorization ${id} is not an effect execution id`
    const used = await this.pool!.query<{ idem_key: string; page: string }>(
      `select idem_key, page from wiki_authorization where authorization_id = $1`,
      [id],
    )
    if (used.rows.some((r) => r.idem_key !== idemKey))
      return `authorization ${id} already used for another effect`
    if (used.rows.some((r) => r.page === page)) return 'consumed-same'
    const ex = await this.pool!.query<{ state: string; idem_key: string }>(
      `select state, idem_key from effect_execution where id = $1`,
      [id],
    )
    const row = ex.rows[0]
    if (!row) return `authorization ${id} names no effect execution`
    if (row.idem_key !== idemKey) return `authorization ${id} belongs to another effect`
    if (row.state !== 'inFlight') return `authorization ${id} is not in flight (${row.state})`
    return 'ok'
  }
}

function applied(
  revision: string,
  confirmed: boolean,
): RawResponse<WriteOutcome<{ revision: string }>> {
  return {
    ok: true,
    value: {
      kind: 'applied',
      value: { revision },
      externalVersion: revision,
      confirmedByReadBack: confirmed,
    },
  }
}
