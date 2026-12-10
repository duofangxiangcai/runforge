import { FrappeStatusError, FrappeTimeoutError } from './frappe'
import type { FrappeDoc, FrappeRestClient, ListDocsOptions } from './frappe'
import { stripTrailingSlashes } from '../util/trailing-slash'
import { frappeRateLimiter, throughLimiter } from './frappe-rate-limit'
import { RateLimitWaitError, type RateLimiter } from './rate-limiter'

// `listDocs` has no page limit (`limit_page_length=0`) and, unless the caller narrows `fields`,
// pulls every column — a full-table scan, unlike the single-document getDoc/createDoc/updateDoc
// calls. It therefore gets its own, more generous timeout. The timeout alone only moves the sizing
// cliff; narrowing `fields` is what removes it, so callers reading a few columns of a large doctype
// should pass them (REQ-0032's sweep does).
const LIST_DOCS_TIMEOUT_MS = 30_000
// A create under load answered in 10-18 s while the document WAS created; a timeout here reports a
// failure for work that landed, and the retry duplicates it.
const CREATE_DOC_TIMEOUT_MS = 30_000

// The two per-call knobs `request` takes beyond method/path/body. Passed by name rather than as
// trailing positional parameters: each caller sets exactly one of them, and positionally the other
// would have to be filled with a placeholder argument just to reach the one that matters.
// One autocomplete hit from Frappe's Link search. `value` is the docname; `description` is that
// doctype's search fields joined for display, and `label` appears only when the doctype defines a
// show-title-field. Shaped by Frappe's `build_for_autosuggest`, not by us.
export interface LinkSearchHit {
  value: string
  description?: string
  label?: string
}

// The two collections of Helpdesk's activity aggregate that we read. It answers three more —
// `communications`, `views`, `calls` — which are deliberately left unmodelled: each one we declare is
// another shape that has to track whatever Helpdesk does to it, and nothing here renders them.
// Rows stay untyped `FrappeDoc`s; naming their columns is the mapping layer's job, not the client's.
export interface TicketActivities {
  comments: FrappeDoc[]
  history: FrappeDoc[]
}

type RequestOpts = {
  // Which envelope field Frappe returns the payload in: `data` for /api/resource, `message` for
  // whitelisted /api/method calls.
  extract?: 'data' | 'message'
  timeoutMs?: number
}

export interface HttpFrappeRestClientOptions {
  // The per-request timeout, 10s unless set; listDocs takes its own (LIST_DOCS_TIMEOUT_MS).
  timeoutMs?: number
  // What every request waits on first; the shared limiter of the base URL's site unless set.
  limiter?: RateLimiter
  // Built on the deployment's global key rather than one person's credential (see sharedCredential).
  shared?: boolean
}

// Real Frappe REST client (DESIGN 2026-06-10 §2.1). One per (baseUrl, authHeader); the auth header is
// `token <api_key>:<api_secret>`, either the acting user's own credential or the deployment's global
// key (FrappeClientFactory decides). Never logs/returns the header. Reusable by the /api/relay BFF now
// and the connector path later.
export class HttpFrappeRestClient implements FrappeRestClient {
  private readonly base: string
  private readonly timeoutMs: number
  private readonly limiter: RateLimiter
  // True when every person shares this credential: ERPNext then sees one service account, and its
  // `whoAmI` says nothing about who is acting.
  readonly sharedCredential: boolean
  // The answer of the first successful whoAmI. A credential does not change who it is.
  private me: Promise<string> | undefined

  constructor(
    baseUrl: string,
    private readonly authHeader: string,
    private readonly fetchImpl: typeof fetch = fetch,
    options: HttpFrappeRestClientOptions = {},
  ) {
    this.base = stripTrailingSlashes(baseUrl)
    this.timeoutMs = options.timeoutMs ?? 10_000
    this.limiter = options.limiter ?? frappeRateLimiter(baseUrl)
    this.sharedCredential = options.shared ?? false
  }

  private headers(multipart = false): Record<string, string> {
    const headers: Record<string, string> = {
      Authorization: this.authHeader,
      Accept: 'application/json',
    }
    // A multipart body has to declare its own boundary in the Content-Type. `fetch` writes that header
    // itself when given a FormData body, so the only correct move here is to leave it off entirely —
    // pinning it to application/json would make Frappe fail to parse the upload.
    if (!multipart) {
      headers['Content-Type'] = 'application/json'
    }
    return headers
  }

  // One request, timed out and error-normalized, returning the raw Response. Shared by the JSON API
  // calls (`request`) and the one call whose body is bytes rather than an envelope (`downloadFile`),
  // so both report an unreachable host, a timeout and a non-2xx identically. It goes through the
  // site's rate limit (frappe-rate-limit.ts): each attempt's timeout starts once its slot is granted,
  // and a request that found no slot in time is a 429 that was never sent.
  private async send(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = this.timeoutMs,
  ): Promise<Response> {
    let res: Response
    try {
      res = await throughLimiter(this.limiter, () => this.attempt(method, path, body, timeoutMs))
    } catch (err) {
      if (err instanceof RateLimitWaitError) {
        throw new FrappeStatusError(429, `ERPNext 429: ${err.message}`)
      }
      throw err
    }
    if (!res.ok) {
      // An error body is usually Frappe's JSON envelope but can be an HTML page (notably on the file
      // routes), so a failed parse degrades to the status text rather than masking the real status.
      const detail = (await res.json().catch(() => ({}))) as {
        exception?: string
        message?: string
      }
      const msg = detail.exception ?? detail.message ?? res.statusText
      throw new FrappeStatusError(res.status, `ERPNext ${res.status}: ${msg}`)
    }
    return res
  }

  // One timed fetch, whatever its status.
  private async attempt(
    method: string,
    path: string,
    body: unknown,
    timeoutMs: number,
  ): Promise<Response> {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    const multipart = body instanceof FormData
    try {
      return await this.fetchImpl(`${this.base}${path}`, {
        method,
        headers: this.headers(multipart),
        body: encodedBody(body),
        signal: ctrl.signal,
      })
    } catch (err) {
      // Network-level failure (DNS, refused, TLS untrusted cert, or our abort/timeout) — never an HTTP
      // status. Surface a clear, credential-free reason instead of a raw "fetch failed". Our own
      // timeout is its own class: that request may have been carried out (FrappeTimeoutError).
      const message = `ERPNext unreachable: ${unreachableReason(err, ctrl.signal.aborted, timeoutMs)}`
      throw ctrl.signal.aborted ? new FrappeTimeoutError(message) : new Error(message)
    } finally {
      clearTimeout(timer)
    }
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    { extract = 'data', timeoutMs = this.timeoutMs }: RequestOpts = {},
  ): Promise<T> {
    const res = await this.send(method, path, body, timeoutMs)
    const json = (await res.json()) as Record<'data' | 'message', T>
    return json[extract]
  }

  getDoc(doctype: string, name: string): Promise<FrappeDoc> {
    return this.request('GET', `/api/resource/${doctype}/${encodeURIComponent(name)}`)
  }

  listDocs(
    doctype: string,
    filters?: Record<string, unknown>,
    fields?: string[],
    options?: ListDocsOptions,
  ): Promise<FrappeDoc[]> {
    // Default `["*"]` keeps every pre-existing caller byte-identical; a caller that passes `fields`
    // moves the sizing cliff out by however much narrower its projection is.
    const projection = JSON.stringify(fields && fields.length > 0 ? fields : ['*'])
    let path = `/api/resource/${doctype}?fields=${encodeURIComponent(projection)}&limit_page_length=${options?.limit ?? 0}`
    if (options?.start) path += `&limit_start=${options.start}`
    if (options?.orderBy) path += `&order_by=${encodeURIComponent(options.orderBy)}`
    const f: unknown[][] = Object.entries(filters ?? {}).map(([k, v]) => [doctype, k, '=', v])
    for (const [k, op, v] of options?.extraFilters ?? []) f.push([doctype, k, op, v])
    if (f.length > 0) {
      path += `&filters=${encodeURIComponent(JSON.stringify(f))}`
    }
    return this.request('GET', path, undefined, { timeoutMs: LIST_DOCS_TIMEOUT_MS })
  }

  createDoc(doctype: string, doc: FrappeDoc): Promise<FrappeDoc> {
    return this.request('POST', `/api/resource/${doctype}`, doc, {
      timeoutMs: CREATE_DOC_TIMEOUT_MS,
    })
  }

  updateDoc(doctype: string, name: string, patch: FrappeDoc): Promise<FrappeDoc> {
    return this.request('PUT', `/api/resource/${doctype}/${encodeURIComponent(name)}`, patch)
  }

  // Upload one file and attach it to an existing document, via Frappe's whitelisted `upload_file`
  // method. It answers `{ message: <File doc> }`, hence `extract: 'message'`. Attaching requires the
  // host document to already exist — a File row points at (doctype, docname), so the ticket has to be
  // created first. That ordering is the same one Frappe's own Desk and Helpdesk UIs impose.
  uploadFile(input: {
    doctype: string
    docname: string
    fileName: string
    content: Uint8Array
    contentType?: string
  }): Promise<FrappeDoc> {
    const form = new FormData()
    form.append('doctype', input.doctype)
    form.append('docname', input.docname)
    // Not a parameter: a public Frappe file is readable by anyone with the URL, no session needed.
    form.append('is_private', '1')
    // Copy into a fresh ArrayBuffer-backed view: a Buffer from the HTTP layer may be a slice of a
    // larger pooled buffer, which `BlobPart` will not accept. Bounded by the per-file size limit.
    const bytes = new Uint8Array(input.content)
    form.append(
      'file',
      new Blob([bytes], { type: input.contentType ?? 'application/octet-stream' }),
      input.fileName,
    )
    return this.request('POST', '/api/method/upload_file', form, { extract: 'message' })
  }

  // Read one attachment's bytes. Frappe serves a private file from the site-relative `file_url` on its
  // File doc, and only to a caller that authenticates — so this is the single call whose response is
  // raw bytes instead of a JSON envelope, and the reason it cannot go through `request()`.
  //
  // `file_url` is data read back out of ERPNext, so it is treated as input, and it is checked two
  // ways before a request is made:
  //
  // 1. A raw-input blocklist for exactly the constructs the WHATWG URL parser (the one `fetch` itself
  //    uses) treats specially in a way that changes which resource gets addressed: a backslash (a path
  //    separator for special schemes), a C0 control character such as a tab, LF or CR (silently
  //    stripped, which can rewrite the string fetch actually sees), and a literal or `%2e`-encoded
  //    dot-segment (walks the path up a directory). Percent-encoding of an ORDINARY character — a
  //    space, non-ASCII text, `+`, `&` — does not change which resource is addressed, so it is
  //    deliberately left alone: ERPNext file names routinely contain those (`Angebot Übersicht.pdf` is
  //    unremarkable), and refusing them turned a working download into a false refusal. An earlier
  //    version of this guard compared the resolved URL back to the raw input byte-for-byte, which
  //    caught the encoding tricks above too, but also refused any filename the parser percent-encoded
  //    on the way out — i.e. most real attachments.
  // 2. Resolving `fileUrl` against the configured base with that same parser and requiring the result
  //    to land on the same origin. This is the exact, mechanism-independent guarantee: whatever trick
  //    might evade the blocklist above, the resolved origin cannot be argued with, because it is the
  //    same resolution the request itself performs. This client carries the ERPNext credential in its
  //    Authorization header, and following an off-host value would hand that credential to whatever
  //    host it named.
  async downloadFile(fileUrl: string): Promise<{ content: Uint8Array; contentType?: string }> {
    const refuse = (): never => {
      throw new Error(`ERPNext unexpected file location: ${fileUrl}`)
    }
    if (
      !/^\/[^/]/.test(fileUrl) ||
      fileUrl.includes('\\') ||
      // eslint-disable-next-line no-control-regex -- deliberately matching C0 controls, not typos
      /[\u0000-\u001f]/.test(fileUrl) ||
      fileUrl.replace(/%2e/gi, '.').includes('..')
    ) {
      return refuse()
    }
    let resolved: URL
    let baseOrigin: string
    try {
      resolved = new URL(fileUrl, this.base)
      baseOrigin = new URL(this.base).origin
    } catch {
      // A malformed value (e.g. an invalid host/port in an embedded absolute URL) is refused the same
      // way as a deliberately hostile one: this call never had a reason to receive garbage, so failing
      // closed with the same message is the safer default and keeps the caller's error handling to one
      // case instead of two.
      return refuse()
    }
    if (resolved.origin !== baseOrigin) {
      return refuse()
    }
    const res = await this.send('GET', fileUrl)
    return {
      content: new Uint8Array(await res.arrayBuffer()),
      contentType: res.headers.get('content-type') ?? undefined,
    }
  }

  // The ERPNext identity (an email) tied to the API key/secret in use — the same "who am I" check
  // Frappe's own Desk UI relies on. Not part of the shared FrappeRestClient port (only the relay
  // connector needs it today): a method on the concrete class, not the interface, to avoid widening
  // that port for its other (unrelated) consumers. Asked once per client; a failed answer is not kept.
  whoAmI(): Promise<string> {
    this.me ??= this.request<string>('GET', '/api/method/frappe.auth.get_logged_user', undefined, {
      extract: 'message',
    }).catch((err: unknown) => {
      this.me = undefined
      throw err
    })
    return this.me
  }

  // Whether the acting user holds `perm` on one document, asked of Frappe itself so write access is
  // never proved by writing. A 404/417 means the method is not whitelisted on this ERPNext version.
  // Frappe answers `{ has_permission: <bool> }` inside `message`; a bare bool is tolerated.
  async hasPermission(doctype: string, name: string, perm: 'read' | 'write'): Promise<boolean> {
    const q = new URLSearchParams({ doctype, docname: name, perm_type: perm })
    const message = await this.request<boolean | { has_permission?: boolean } | null>(
      'GET',
      `/api/method/frappe.client.has_permission?${q}`,
      undefined,
      { extract: 'message' },
    )
    return message === true || (typeof message === 'object' && message?.has_permission === true)
  }

  // Frappe's Link-field autocomplete — the same call Desk makes while you type into a Link field.
  // Using it rather than listing the doctype ourselves means the search runs **as the acting user**:
  // Frappe applies that doctype's own search fields and the caller's user permissions, so we neither
  // reimplement matching nor decide who may see whom.
  //
  // `search_link` returns its list instead of writing frappe.response, so the REST layer wraps it in
  // the `message` envelope — same as upload_file and get_logged_user. (Checked against frappe
  // version-15 and develop; both `return build_for_autosuggest(...)`.)
  //
  // POST, not GET: `filters` is a nested object and search_link accepts `str | dict | list`, so a JSON
  // body arrives as a dict with no query-string encoding to get wrong.
  searchLink(input: {
    doctype: string
    txt: string
    filters?: Record<string, unknown>
    pageLength?: number
  }): Promise<LinkSearchHit[]> {
    return this.request(
      'POST',
      '/api/method/frappe.desk.search.search_link',
      {
        doctype: input.doctype,
        txt: input.txt,
        ...(input.filters ? { filters: input.filters } : {}),
        ...(input.pageLength ? { page_length: input.pageLength } : {}),
      },
      { extract: 'message' },
    )
  }

  // Assign an existing document to one or more users, via Frappe's standard assignment method.
  //
  // Setting the document's `_assign` field directly is NOT equivalent and must not be substituted: it
  // would leave the field populated while creating no ToDo, so the assignee is never actually told.
  // This method creates the ToDo per user and maintains `_assign` itself.
  //
  // The fields go flat rather than nested under `args`: `assign_to.add(args=None)` delegates to `_add`,
  // which falls back to `frappe.local.form_dict` — so the request body's own keys are what it reads.
  // `assign_to` is passed through `frappe.parse_json`, hence the JSON string: that is the form Desk
  // itself sends and it parses unambiguously.
  //
  // Like uploadFile, this needs the host document to already exist — a ToDo points at (doctype,
  // docname), so the ticket has to be created first.
  assignTo(input: { doctype: string; docname: string; users: string[] }): Promise<unknown> {
    return this.request(
      'POST',
      '/api/method/frappe.desk.form.assign_to.add',
      {
        doctype: input.doctype,
        name: input.docname,
        assign_to: JSON.stringify(input.users),
      },
      { extract: 'message' },
    )
  }

  // One ticket's activity feed, through Helpdesk's own aggregate rather than by listing the doctypes
  // ourselves. Using it means the two collections arrive already joined to their author (Helpdesk fills
  // a `user` object per row), and that permission on `HD Ticket Activity` / `HD Ticket Comment` is
  // decided by Helpdesk under the acting user's credential — a caller who may not read one of them
  // gets an empty list from Helpdesk rather than an error from us.
  //
  // POST with the ticket flat in the body: like assign_to.*, the method reads its argument off
  // `frappe.local.form_dict`, so a nested `args` wrapper would arrive as nothing it looks for.
  //
  // The response's other three collections (communications/views/calls) are dropped here — see
  // TicketActivities. Both of the ones we keep default to `[]` so a caller never has to guard.
  async getTicketActivities(ticket: string): Promise<TicketActivities> {
    const res = await this.request<Partial<TicketActivities>>(
      'POST',
      '/api/method/helpdesk.helpdesk.doctype.hd_ticket.api.get_ticket_activities',
      { ticket },
      { extract: 'message' },
    )
    return { comments: res?.comments ?? [], history: res?.history ?? [] }
  }

  // Withdraw one assignment, closing its ToDo and dropping the user from `_assign`.
  //
  // The payload is NOT the mirror of assignTo's, and the difference is a trap worth stating: `add`
  // reads `assign_to` through `frappe.parse_json` and wants a JSON list, while `remove` compares it
  // directly against a ToDo's `allocated_to` and wants one bare email. A JSON string here silently
  // matches nobody, so callers with several people to drop must call this once per person.
  unassignFrom(input: { doctype: string; docname: string; user: string }): Promise<unknown> {
    return this.request(
      'POST',
      '/api/method/frappe.desk.form.assign_to.remove',
      {
        doctype: input.doctype,
        name: input.docname,
        assign_to: input.user,
      },
      { extract: 'message' },
    )
  }
}

// A FormData body goes out as is (multipart), anything else as JSON, and no body stays absent.
function encodedBody(body: unknown): FormData | string | undefined {
  if (body === undefined) return undefined
  return body instanceof FormData ? body : JSON.stringify(body)
}

function unreachableReason(err: unknown, aborted: boolean, timeoutMs: number): string {
  if (aborted) return `timed out after ${timeoutMs}ms`
  return err instanceof Error ? err.message : String(err)
}
