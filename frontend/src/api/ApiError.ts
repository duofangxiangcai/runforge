// The one error every central API call throws. It folds the semantics of the hand-rolled HttpError
// classes into one shape: the HTTP status, the sentence to show, the parsed body, the machine code
// and the reason list a Nest refusal carries, and the kind of failure (see `ApiErrorKind`).

export type ApiErrorKind =
  // The server answered with a non-2xx status other than 401.
  | 'http'
  // 401: the credentials were missing, wrong or expired.
  | 'auth'
  // No HTTP answer at all (offline, DNS, CORS).
  | 'network'
  // The caller's AbortSignal fired; callers that cancel on purpose ignore this kind.
  | 'aborted'
  // A 2xx answer whose body was not the JSON the caller asked for.
  | 'parse'

export interface ApiErrorInit {
  kind: ApiErrorKind
  // 0 when no HTTP answer came back (`network`).
  status: number
  message: string
  // The parsed error body: JSON when it parsed, the raw text otherwise, null when empty.
  body?: unknown
  // The `code` field of a JSON error body, e.g. 'session-invalid'.
  code?: string | null
  // Every reason a Nest `message: string[]` listed; a single message becomes a one-item list.
  messages?: string[]
  cause?: unknown
}

// The reason list a Nest refusal body carries: `message` as a string or a list of strings. Empty
// when the body has none (a plain status answer, HTML from a proxy, no body).
export function nestMessages(body: unknown): string[] {
  if (typeof body !== 'object' || body === null) return []
  const message = (body as { message?: unknown }).message
  if (typeof message === 'string' && message) return [message]
  if (Array.isArray(message)) return message.map(String).filter(Boolean)
  return []
}

export class ApiError extends Error {
  readonly kind: ApiErrorKind
  readonly status: number
  readonly body: unknown
  readonly code: string | null
  readonly messages: string[]

  constructor(init: ApiErrorInit) {
    super(init.message, init.cause === undefined ? undefined : { cause: init.cause })
    this.name = 'ApiError'
    this.kind = init.kind
    this.status = init.status
    this.body = init.body ?? null
    this.code = init.code ?? null
    this.messages = init.messages ?? [init.message]
  }

  // The same failure under a different sentence, for callers whose users already read a fixed text.
  withMessage(message: string): ApiError {
    return new ApiError({
      kind: this.kind,
      status: this.status,
      message,
      body: this.body,
      code: this.code,
      messages: this.messages,
      cause: this.cause,
    })
  }

  get isAuth(): boolean {
    return this.kind === 'auth'
  }

  get isAborted(): boolean {
    return this.kind === 'aborted'
  }

  get isNetwork(): boolean {
    return this.kind === 'network'
  }

  get isForbidden(): boolean {
    return this.status === 403
  }

  get isNotFound(): boolean {
    return this.status === 404
  }

  get isConflict(): boolean {
    return this.status === 409
  }
}
