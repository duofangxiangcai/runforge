import { PayloadTooLargeException } from '@nestjs/common'
import { errorMessage } from '../../core/util/error-message'
import { stripTrailingSlashes } from '../../core/util/trailing-slash'
import { MAX_FILE_BYTES } from '../attachment-rules'
import type { AttachmentUpload } from '../relay-contract'

// Atlassian Document Format: the JSON tree Jira Cloud v3 uses for every rich-text field.
export interface AdfNode {
  type: string
  text?: string
  content?: AdfNode[]
  attrs?: Record<string, unknown>
}
export interface AdfDoc {
  type: 'doc'
  version: 1
  content: AdfNode[]
}

export interface JiraUser {
  accountId: string
  emailAddress?: string
  displayName?: string
}
export interface JiraHistory {
  id: string
  author?: JiraUser
  created: string
  items: { field: string; fromString?: string | null; toString?: string | null }[]
}
export interface JiraIssue {
  id: string
  key: string
  fields: Record<string, unknown>
  changelog?: { histories: JiraHistory[] }
}
export interface JiraComment {
  id: string
  author?: JiraUser
  body?: unknown
  created: string
  updated?: string
}
export interface JiraAttachment {
  id: string
  filename: string
  size: number
  mimeType?: string
  content?: string
  created?: string
}

export class JiraHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'JiraHttpError'
  }
}

export const isJiraNotFound = (e: unknown): boolean =>
  e instanceof JiraHttpError && e.status === 404

const SEARCH_PAGE = 100
const TIMEOUT_MS = 15_000

// Thin Jira Cloud REST v3 client. One per (baseUrl, authHeader), the header being `Basic base64(email:token)`
// of the acting user. Never logs or returns the header, and no error message contains it.
export class JiraRestClient {
  private readonly base: string

  constructor(
    baseUrl: string,
    private readonly authHeader: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.base = stripTrailingSlashes(baseUrl)
  }

  // `path` is relative to the base and is what appears in error messages (query strings included, they
  // carry no secret).
  private async send(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
  ): Promise<Response> {
    const multipart = body instanceof FormData
    const headers: Record<string, string> = {
      Authorization: this.authHeader,
      Accept: 'application/json',
      ...extraHeaders,
    }
    // A multipart body declares its own boundary; fetch writes the Content-Type itself.
    if (body !== undefined && !multipart) headers['Content-Type'] = 'application/json'
    const res = await this.fetchOnce(`${this.base}${path}`, {
      method,
      headers,
      body: requestBody(body),
    })
    if (!res.ok) await this.fail(method, path, res)
    return res
  }

  // One fetch under the timeout; a network failure or timeout becomes "Jira unreachable".
  private async fetchOnce(url: string, init: RequestInit): Promise<Response> {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
    try {
      return await this.fetchImpl(url, { ...init, signal: ctrl.signal })
    } catch (err) {
      const reason = ctrl.signal.aborted ? `timed out after ${TIMEOUT_MS}ms` : errorMessage(err)
      throw new Error(`Jira unreachable: ${reason}`)
    } finally {
      clearTimeout(timer)
    }
  }

  private async fail(method: string, path: string, res: Response): Promise<never> {
    const text = await res.text().catch(() => '')
    throw new JiraHttpError(
      res.status,
      `${method} ${path}: ${res.status} ${text.slice(0, 200)}`.trim(),
    )
  }

  private async json<T>(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ): Promise<T> {
    const res = await this.send(method, path, body, extraHeaders)
    // 204 No Content (transitions, assignee, update) has no body.
    const text = await res.text()
    return (text === '' ? undefined : JSON.parse(text)) as T
  }

  myself(): Promise<JiraUser> {
    return this.json('GET', '/rest/api/3/myself')
  }

  async search(jql: string, fields: string[]): Promise<JiraIssue[]> {
    const out: JiraIssue[] = []
    let nextPageToken: string | undefined
    do {
      const page = await this.json<{
        issues?: JiraIssue[]
        nextPageToken?: string
        isLast?: boolean
      }>('POST', '/rest/api/3/search/jql', {
        jql,
        fields,
        maxResults: SEARCH_PAGE,
        ...(nextPageToken ? { nextPageToken } : {}),
      })
      out.push(...(page.issues ?? []))
      nextPageToken = page.isLast ? undefined : page.nextPageToken
    } while (nextPageToken)
    return out
  }

  getIssue(
    key: string,
    opts: { fields?: string[]; expandChangelog?: boolean } = {},
  ): Promise<JiraIssue> {
    const q: string[] = []
    if (opts.fields) q.push(`fields=${encodeURIComponent(opts.fields.join(','))}`)
    if (opts.expandChangelog) q.push('expand=changelog')
    const qs = q.length > 0 ? `?${q.join('&')}` : ''
    return this.json('GET', `/rest/api/3/issue/${encodeURIComponent(key)}${qs}`)
  }

  createIssue(fields: Record<string, unknown>): Promise<{ key: string }> {
    return this.json('POST', '/rest/api/3/issue', { fields })
  }

  async updateIssue(key: string, fields: Record<string, unknown>): Promise<void> {
    await this.json('PUT', `/rest/api/3/issue/${encodeURIComponent(key)}`, { fields })
  }

  async transitions(key: string): Promise<{ id: string; name: string; to: { name: string } }[]> {
    const r = await this.json<{
      transitions?: { id: string; name: string; to: { name: string } }[]
    }>('GET', `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`)
    return r.transitions ?? []
  }

  async doTransition(key: string, transitionId: string): Promise<void> {
    await this.json('POST', `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, {
      transition: { id: transitionId },
    })
  }

  // Every page, oldest first. Jira reports `total`, so paging stops there or on an empty page.
  async comments(key: string): Promise<JiraComment[]> {
    const out: JiraComment[] = []
    let startAt = 0
    for (;;) {
      const page = await this.json<{ comments?: JiraComment[]; total?: number }>(
        'GET',
        `/rest/api/3/issue/${encodeURIComponent(key)}/comment?orderBy=created&startAt=${startAt}&maxResults=100`,
      )
      const rows = page.comments ?? []
      out.push(...rows)
      startAt += rows.length
      if (rows.length === 0 || startAt >= (page.total ?? 0)) return out
    }
  }

  addComment(key: string, body: AdfDoc): Promise<JiraComment> {
    return this.json('POST', `/rest/api/3/issue/${encodeURIComponent(key)}/comment`, { body })
  }

  async addAttachment(key: string, file: AttachmentUpload): Promise<JiraAttachment> {
    const form = new FormData()
    // Fresh ArrayBuffer-backed view: a pooled Buffer slice is not an acceptable BlobPart.
    const bytes = new Uint8Array(file.content)
    form.append(
      'file',
      new Blob([bytes], { type: file.contentType ?? 'application/octet-stream' }),
      file.fileName,
    )
    const rows = await this.json<JiraAttachment[]>(
      'POST',
      `/rest/api/3/issue/${encodeURIComponent(key)}/attachments`,
      form,
      { 'X-Atlassian-Token': 'no-check' },
    )
    return rows[0]
  }

  attachment(id: string): Promise<JiraAttachment> {
    return this.json('GET', `/rest/api/3/attachment/${encodeURIComponent(id)}`)
  }

  // `contentUrl` is read back out of Jira, so it is input: it must resolve to the configured origin,
  // otherwise the Authorization header would be sent to whatever host the value names. Jira answers
  // it with a redirect to its media host; that one hop is followed WITHOUT the Authorization header
  // (the redirect URL carries its own token), whatever its origin. A body over the attachment cap is
  // refused (413), by content-length when present, else while it is read: the read stops at the
  // first chunk past the cap, so an unannounced huge body is never buffered whole.
  async download(contentUrl: string): Promise<{ content: Uint8Array; contentType?: string }> {
    let resolved: URL
    try {
      resolved = new URL(contentUrl, this.base)
    } catch {
      throw new Error('Jira unexpected file location')
    }
    if (resolved.origin !== new URL(this.base).origin) {
      throw new Error('Jira unexpected file location')
    }
    const path = `${resolved.pathname}${resolved.search}`
    let res = await this.fetchOnce(`${this.base}${path}`, {
      method: 'GET',
      headers: { Authorization: this.authHeader, Accept: 'application/json' },
      redirect: 'manual',
    })
    if (isRedirect(res.status)) {
      const next = redirectTarget(res, resolved)
      res = await this.fetchOnce(next, { method: 'GET', redirect: 'manual' })
      if (isRedirect(res.status)) throw new Error('Jira download: more than one redirect')
    }
    if (!res.ok) await this.fail('GET', path, res)
    const content = await readCappedBody(res)
    return { content, contentType: res.headers.get('content-type') ?? undefined }
  }

  searchAssignable(projectKey: string, query: string): Promise<JiraUser[]> {
    return this.json(
      'GET',
      `/rest/api/3/user/assignable/search?project=${encodeURIComponent(projectKey)}&query=${encodeURIComponent(query)}&maxResults=10`,
    )
  }

  findUser(query: string): Promise<JiraUser[]> {
    return this.json('GET', `/rest/api/3/user/search?query=${encodeURIComponent(query)}`)
  }

  async setAssignee(key: string, accountId: string | null): Promise<void> {
    await this.json('PUT', `/rest/api/3/issue/${encodeURIComponent(key)}/assignee`, { accountId })
  }

  async issueTypes(projectKey: string): Promise<{ id: string; name: string; subtask: boolean }[]> {
    const r = await this.json<{
      issueTypes?: { id: string; name: string; subtask: boolean }[]
    }>('GET', `/rest/api/3/issue/createmeta/${encodeURIComponent(projectKey)}/issuetypes`)
    return r.issueTypes ?? []
  }
}

const isRedirect = (status: number): boolean => status >= 300 && status < 400

// The Location of a redirect, resolved against the request URL; http(s) only.
function redirectTarget(res: Response, from: URL): string {
  const location = res.headers.get('location')
  let next: URL
  try {
    next = new URL(location ?? '', from)
  } catch {
    throw new Error('Jira download: unreadable redirect')
  }
  if (!location || (next.protocol !== 'https:' && next.protocol !== 'http:')) {
    throw new Error('Jira download: unreadable redirect')
  }
  return next.toString()
}

// The fetch body: none, a FormData as is (multipart), anything else as JSON.
function requestBody(body: unknown): RequestInit['body'] {
  if (body === undefined) return undefined
  if (body instanceof FormData) return body
  return JSON.stringify(body)
}

function tooLarge(): PayloadTooLargeException {
  return new PayloadTooLargeException(`Attachment exceeds ${MAX_FILE_BYTES} bytes`)
}

// Reads the whole body under the attachment cap: refused up front by content-length, else at the
// first chunk past the cap (the reader is cancelled, so a huge body is never buffered whole).
async function readCappedBody(res: Response): Promise<Uint8Array> {
  if (Number(res.headers.get('content-length') ?? 0) > MAX_FILE_BYTES) throw tooLarge()
  const chunks: Uint8Array[] = []
  let size = 0
  if (res.body) {
    const reader = res.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_FILE_BYTES) {
        await reader.cancel()
        throw tooLarge()
      }
      chunks.push(value)
    }
  }
  const content = new Uint8Array(size)
  let at = 0
  for (const c of chunks) {
    content.set(c, at)
    at += c.byteLength
  }
  return content
}
