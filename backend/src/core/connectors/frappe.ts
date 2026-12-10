// The Frappe REST seam (DESIGN-0014-B). The HD Ticket relay (`relay/`) and the KB article reader talk
// to Frappe over this port; `HttpFrappeRestClient` is the production binding. The port has no delete
// (retirement is a soft-cancel write).

// A raw DocType record as Frappe returns it — snake_case fields, workflow-label state, child tables as
// arrays. The connector never lets this shape escape; it maps to/from the relay shape.
export interface FrappeDoc {
  [field: string]: unknown
}

// Optional extras for `listDocs`; omitting all of them is the old unpaged, unordered read.
export interface ListDocsOptions {
  // Page size / offset (`limit_page_length` / `limit_start`). Without `limit` the read is unpaged.
  limit?: number
  start?: number
  // Frappe `order_by`, e.g. 'modified desc'.
  orderBy?: string
  // Filters beyond equality: [field, operator, value], e.g. ['modified', '>=', '2026-10-10 10:00:00'].
  extraFilters?: Array<[string, string, unknown]>
}

export interface FrappeRestClient {
  getDoc(doctype: string, name: string): Promise<FrappeDoc>
  // `fields` narrows the columns fetched. Omitted means `["*"]` — every existing caller relies on
  // that, so it must stay the default. A full-column, unpaged read is a sizing cliff on big
  // doctypes, so any caller that needs only a few columns should say so.
  listDocs(
    doctype: string,
    filters?: Record<string, unknown>,
    fields?: string[],
    options?: ListDocsOptions,
  ): Promise<FrappeDoc[]>
  createDoc(doctype: string, doc: FrappeDoc): Promise<FrappeDoc>
  updateDoc(doctype: string, name: string, patch: FrappeDoc): Promise<FrappeDoc>
}

// A Frappe call ERPNext answered with a status outside 2xx. The message keeps the
// `ERPNext <status>: <detail>` form every log line and caller already reads; `status` is what a
// caller decides on, so a 404 can be told from an outage without parsing the text.
export class FrappeStatusError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'FrappeStatusError'
  }
}

// A Frappe call this side gave up on after its timeout. Unlike a refused connection, the request
// may have reached ERPNext and been carried out there: a write that times out may have happened.
export class FrappeTimeoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FrappeTimeoutError'
  }
}

/** Whether ERPNext answered "not found" (HTTP 404) for the document asked for. */
export function isFrappeNotFound(err: unknown): boolean {
  return err instanceof FrappeStatusError && err.status === 404
}
