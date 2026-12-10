import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { sleep } from '../util/sleep'
import { sha256Hex } from '../util/sha256'

/**
 * The model bridge (design record 2026-10-12-model-bridge-design): tool-less chat calls answered by
 * a local Claude Code session instead of a paid API. The backend writes one request file per call
 * into a queue directory; the serving session hands each to a subagent on its subscription and
 * marks the answer done. The session's side of the contract is the PROTOCOL.md in that directory.
 */

/** The queue directory, shared with the serving session. Unset: the bridge refuses every call. */
export const MODEL_BRIDGE_DIR_ENV = 'MODEL_BRIDGE_DIR'
/** The bearer a caller must present. Unset: the bridge refuses every call. */
export const MODEL_BRIDGE_TOKEN_ENV = 'MODEL_BRIDGE_TOKEN'
/** Where callers reach the bridge; the `bridge/<model>` route's base URL. */
export const MODEL_BRIDGE_URL_ENV = 'MODEL_BRIDGE_URL'
/** The controller's route, and the body reader's in `bootstrap.ts`: one spelling for both. */
export const MODEL_BRIDGE_ROUTE = 'model-bridge/v1'
export const MODEL_BRIDGE_COMPLETIONS = 'chat/completions'

export interface BridgeRequest {
  readonly id: string
  readonly model: string
  readonly system: string
  readonly user: string
  readonly responseFormat: { readonly name: string; readonly schema: unknown } | null
  /** The asking in-process agent (`metadata.purpose`, e.g. `agent:product-owner`); null for lanes. */
  readonly purpose: string | null
  readonly deadline: string
}

// A purpose is a label for the serving side, never free text: anything else is dropped to null.
const PURPOSE = /^[A-Za-z0-9:._-]{1,64}$/

export type BridgeAnswer = { ok: true; text: string } | { ok: false; reason: string }

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)

// The requested answer schema: null when none is asked for, undefined when the field is not a
// json_schema response format.
function responseFormatOf(raw: unknown): BridgeRequest['responseFormat'] | undefined {
  if (raw === undefined) return null
  const rf = isObj(raw) ? raw : {}
  const js = isObj(rf.json_schema) ? rf.json_schema : null
  if (rf.type !== 'json_schema' || js === null || typeof js.name !== 'string') return undefined
  return { name: js.name, schema: js.schema }
}

/**
 * The bridge request for an OpenAI chat-completions body, or why there is none. Only the shape the
 * harness sends (`chat-stream.ts`): streamed, one system and one user message of plain text, and at
 * most a JSON schema to answer in. Anything else is refused rather than half understood.
 */
export function bridgeRequestOf(
  body: unknown,
  now: Date,
  timeoutMs: number,
): { ok: true; request: BridgeRequest } | { ok: false; reason: string } {
  if (!isObj(body)) return { ok: false, reason: 'the body is not a JSON object' }
  if (body.stream !== true) return { ok: false, reason: 'only streamed calls are served' }
  if (typeof body.model !== 'string' || body.model.trim() === '')
    return { ok: false, reason: 'model is missing' }
  const messages = Array.isArray(body.messages) ? body.messages : []
  const system = messages.filter((m) => isObj(m) && m.role === 'system')
  const user = messages.filter((m) => isObj(m) && m.role === 'user')
  if (system.length > 1 || user.length !== 1 || system.length + user.length !== messages.length)
    return { ok: false, reason: 'expected at most one system message and exactly one user message' }
  const text = (m: unknown): string | null =>
    isObj(m) && typeof m.content === 'string' ? m.content : null
  const systemText = system.length === 0 ? '' : text(system[0])
  const userText = text(user[0])
  if (systemText === null || userText === null)
    return { ok: false, reason: 'message content must be plain text' }
  const responseFormat = responseFormatOf(body.response_format)
  if (responseFormat === undefined)
    return { ok: false, reason: 'response_format must be a json_schema' }
  const purpose = isObj(body.metadata) ? body.metadata.purpose : undefined
  return {
    ok: true,
    request: {
      // Sortable by arrival, unique, and inside the serving session's id pattern [A-Za-z0-9._-]+.
      id: `${now.getTime()}-${randomUUID().slice(0, 8)}`,
      model: body.model.trim(),
      system: systemText,
      user: userText,
      responseFormat,
      purpose: typeof purpose === 'string' && PURPOSE.test(purpose) ? purpose : null,
      deadline: new Date(now.getTime() + timeoutMs).toISOString(),
    },
  }
}

/** Puts the request in the queue: written whole under a temporary name, then renamed into view. */
export async function submitBridgeRequest(dir: string, request: BridgeRequest): Promise<void> {
  const target = join(dir, 'requests', `${request.id}.json`)
  await writeFile(`${target}.tmp`, JSON.stringify(request))
  await rename(`${target}.tmp`, target)
}

/**
 * The requests submitted so far, by what the model is asked, so a call asked again while an earlier
 * one with the same content is still within its deadline shares that one's answer instead of
 * queueing a second subagent. The case it exists for (L-0131): a caller whose budget ran out a moment
 * before the session marked the answer done retries the same prompt, and that answer is already on
 * disk. A failed earlier request is not shared; the call is queued again.
 */
export class BridgeQueue {
  private readonly open = new Map<string, BridgeRequest>()

  /** The request to wait on: the earlier one with this content, or `request`, now queued. */
  async submit(dir: string, request: BridgeRequest, now: number): Promise<BridgeRequest> {
    for (const [key, r] of this.open) if (Date.parse(r.deadline) <= now) this.open.delete(key)
    const key = sha256Hex(
      JSON.stringify([
        request.model,
        request.system,
        request.user,
        request.responseFormat,
        request.purpose,
      ]),
    )
    const earlier = this.open.get(key)
    if (earlier && !existsSync(join(dir, 'responses', `${earlier.id}.error`))) return earlier
    await submitBridgeRequest(dir, request)
    this.open.set(key, request)
    return request
  }
}

/**
 * Waits for the serving session to mark the request done (or failed). The answer file is read only
 * after `.done` exists, because the session writes `.done` once the subagent has finished writing.
 */
export async function awaitBridgeAnswer(
  dir: string,
  id: string,
  until: number,
  opts: { signal?: AbortSignal; pollMs?: number; now?: () => number } = {},
): Promise<BridgeAnswer> {
  const now = opts.now ?? Date.now
  const base = join(dir, 'responses', id)
  for (;;) {
    if (opts.signal?.aborted) return { ok: false, reason: 'the caller went away' }
    if (existsSync(`${base}.error`))
      return { ok: false, reason: (await readFile(`${base}.error`, 'utf8')).trim() || 'failed' }
    if (existsSync(`${base}.done`)) {
      if (!existsSync(`${base}.txt`))
        return { ok: false, reason: 'marked done without an answer file' }
      return { ok: true, text: await readFile(`${base}.txt`, 'utf8') }
    }
    if (now() >= until) return { ok: false, reason: 'no answer before the deadline' }
    await sleep(opts.pollMs ?? 500)
  }
}
