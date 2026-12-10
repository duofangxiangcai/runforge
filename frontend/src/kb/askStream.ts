import { ApiError, apiFetch, nestMessages } from '@/api'
import type { AssistantCitation } from '@/kb/assistant'
import type { DegradedReasonLike } from '@/kb/degraded'

// Reads the backend's SSE answer stream (POST /api/kb/ask) with fetch + ReadableStream — NOT
// EventSource, because we must send the bearer (spec §6/§7). The frontend never talks to Anthropic:
// it only knows this same-origin endpoint and our own event contract. No identity is sent in the body;
// only the bearer header the rest of the app already uses to authenticate to our BFF.

// Hand-maintained mirror of the backend's `AnswerEvent` (core/kb/answer/answer.types.ts). Kept honest
// by `degraded.spec.ts`, which reads that file and fails when a variant here is missing — this union
// silently losing a variant is how the `degraded` caveat went unrendered for three backend commits.
//
// `degraded` arrives BEFORE the first token of the generation it qualifies, and may arrive more than
// once for one answer (the agentic escape hatch re-retrieves). It is never an error.
export type AskEvent =
  | { type: 'token'; text: string }
  | { type: 'citations'; citations: AssistantCitation[] }
  | { type: 'searching'; query: string }
  | { type: 'reading'; documentId: string }
  // This turn took the code-search channel. **No query/path**: the backend has neither (the CLI's grep results
  // never leave the subprocess), so nothing here may pretend otherwise. See the note on the matching variant in the backend's answer.types.ts.
  | { type: 'code_search_started' }
  | { type: 'degraded'; reason: DegradedReasonLike }
  | { type: 'done' }

// `citations` carries objects, not primitives — `Array.isArray` alone certifies the array shell but
// says nothing about what is inside it, and a `value is AssistantCitation[]` predicate that does not
// check every element is the same lie `isAnnotation` (rightly) refuses to tell for `nodeNotes`/
// `assumptions`. `stores/kb.ts` assigns `citations` straight through and `KbAssistantPanel.vue` reads
// `c.documentId`/`c.anchor`/`c.label` off each one with no guard of its own, so a `null`/partial
// element here is a render-time `TypeError` with nothing in the app to catch it.
function isAssistantCitation(value: unknown): value is AssistantCitation {
  const c = value as Partial<AssistantCitation> | null
  return (
    !!c &&
    typeof c.documentId === 'string' &&
    typeof c.anchor === 'string' &&
    typeof c.label === 'string'
  )
}

// Runtime guard for one SSE frame. The backend writes these; nothing here re-checks it, so a
// malformed/renamed/truncated frame must not reach `onEvent` typed as though it were valid — a
// missing `reason` on a `degraded` frame silently disables the caveat, and a non-string `text` on a
// `token` frame corrupts the rendered answer. `DegradedReasonLike` deliberately accepts any string
// (a newer backend may add a reason this frontend does not yet name), so the guard only requires it
// to BE a string, never one of a fixed set.
export function isAskEvent(value: unknown): value is AskEvent {
  if (!value || typeof value !== 'object') return false
  const v = value as { type?: unknown }
  switch (v.type) {
    case 'token':
      return typeof (v as { text?: unknown }).text === 'string'
    case 'citations': {
      const citations = (v as { citations?: unknown }).citations
      return Array.isArray(citations) && citations.every(isAssistantCitation)
    }
    case 'searching':
      return typeof (v as { query?: unknown }).query === 'string'
    case 'reading':
      return typeof (v as { documentId?: unknown }).documentId === 'string'
    case 'code_search_started':
      return true
    case 'degraded':
      return typeof (v as { reason?: unknown }).reason === 'string'
    case 'done':
      return true
    default:
      return false
  }
}

// A refusal the backend made *before* the SSE stream opened, so it is a real HTTP status with a JSON
// body (c0ddbee). `status` is kept because the two the backend distinguishes are for two different
// people: 400 means the caller named a knowledge base that does not exist and should pick another one;
// 503 means CLI answering is not set up on this server and only whoever runs the deployment can fix
// it. Collapsing them into one "unavailable" sends both of them to look at the wrong thing.
export class KbAskError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'KbAskError'
  }
}

// Nest puts the sentence the backend actually wrote in `message` — including the list of ids CLI mode
// IS available for. `statusText` is the generic reason phrase ("Bad Request") and carries none of it,
// which is how a precise refusal reaches the user as "kb.ask failed: 400 Bad Request". `ApiError`
// already holds that sentence; only a body without one (a proxy error page, an empty body) falls
// back to the status line.
function refusalMessage(e: ApiError): string {
  return nestMessages(e.body).length > 0 ? e.message : `kb.ask failed: ${e.message}`
}

// One completed question and answer. The backend stores no conversation: multi-turn context works by the caller
// sending the earlier turns along each time (the backend-side mirror is `AskHistoryTurn` in
// `core/kb/answer/answer.types.ts`). Only the question and the final answer text travel -- citation numbers belong to the turn that produced them, and the backend strips them on replay.
export interface AskHistoryTurn {
  question: string
  answer: string
}

interface AskOptions {
  kb?: string
  cliMode?: boolean
  threadId?: string
  codeSearch?: boolean
  history?: AskHistoryTurn[]
}

function askBody(
  question: string,
  limit: number,
  deepSearch: boolean,
  opts: AskOptions | undefined,
): Record<string, unknown> {
  return {
    question,
    limit,
    deepSearch,
    ...(opts?.kb ? { kb: opts.kb } : {}),
    ...(opts?.cliMode ? { cliMode: true } : {}),
    ...(opts?.threadId ? { threadId: opts.threadId } : {}),
    // An empty history sends no key at all: the first turn's body is byte-identical to today's, and the
    // backend's `parseHistory(undefined)` then does nothing.
    ...(opts?.history?.length ? { history: opts.history } : {}),
    codeSearch: opts?.codeSearch === true,
  }
}

// One SSE frame as an event, or null for an empty, malformed or unknown frame.
function parseFrame(frame: string): AskEvent | null {
  // SSE lets one payload span several `data:` lines; they join with '\n' (WHATWG HTML, "event
  // stream interpretation"). Taking only the first line would hand JSON.parse half a payload.
  const data = frame
    .split('\n')
    .filter((l) => l.startsWith('data:'))
    .map((l) => l.slice('data:'.length))
    .join('\n')
  if (!data.trim()) {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(data)
  } catch {
    // Malformed frame (truncated chunk, non-JSON) — skip it instead of rejecting the whole
    // stream; the rest of the answer may still be usable.
    return null
  }
  return isAskEvent(parsed) ? parsed : null
}

export async function streamAsk(
  question: string,
  limit: number,
  token: string | null,
  onEvent: (ev: AskEvent) => void,
  deepSearch = false,
  opts?: AskOptions,
): Promise<void> {
  let res: Response
  try {
    res = await apiFetch<Response>('/api/kb/ask', {
      method: 'POST',
      token: () => token,
      parse: 'response',
      body: askBody(question, limit, deepSearch, opts),
    })
  } catch (e) {
    if (e instanceof ApiError && (e.kind === 'http' || e.kind === 'auth')) {
      throw new KbAskError(e.status, refusalMessage(e))
    }
    throw e
  }
  if (!res.body) {
    throw new KbAskError(res.status, `kb.ask failed: ${res.status} ${res.statusText} (no body)`)
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let finished = false
  let sawDone = false
  const dispatch = (frame: string): void => {
    const parsed = parseFrame(frame)
    if (parsed === null) {
      return
    }
    if (parsed.type === 'done') {
      sawDone = true
    }
    onEvent(parsed)
  }
  try {
    for (;;) {
      const { done, value } = await reader.read()
      // The final `decode()` flushes a multi-byte character split across the last chunk. CRLF is a
      // legal SSE line ending (a proxy may rewrite to it), so normalise before looking for the blank
      // line; a lone '\r' at a chunk end stays in the buffer until its '\n' arrives.
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true })
      buffer = buffer.replaceAll('\r\n', '\n')
      let sep: number
      while ((sep = buffer.indexOf('\n\n')) >= 0) {
        dispatch(buffer.slice(0, sep))
        buffer = buffer.slice(sep + 2)
      }
      if (done) {
        finished = true
        break
      }
    }
  } finally {
    // Leaving early (a read that rejected, an `onEvent` that threw) must not keep the connection open.
    if (!finished) {
      void reader.cancel().catch(() => undefined)
    }
  }
  // A last frame the server closed without the trailing blank line is still a frame.
  dispatch(buffer)
  // Every backend generator ends a complete answer with `done`. A stream that closes without it broke
  // off mid-answer (a generator that threw after the 200 went out, a CLI that died after its first
  // events); resolving here would present half an answer as a finished one, so it is a failure.
  if (!sawDone) {
    throw new Error('kb.ask failed: the answer stream ended before the answer was complete')
  }
}
