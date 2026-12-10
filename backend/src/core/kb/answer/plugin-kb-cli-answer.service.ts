import { Logger } from '@nestjs/common'
import { basename } from 'node:path'
import type { AnswerCitation, AnswerEvent } from './answer.types'
import type { PluginKb } from '../plugin-kb-config'
import { createPluginKbCliStreamer } from './plugin-kb-cli-streamer'

export const MAX_CLI_SESSIONS = 500
export const CLI_SESSION_TTL_MS = 24 * 60 * 60 * 1000

export function readPathToCitation(kb: PluginKb, filePath: string): AnswerCitation | null {
  const root = kb.repoPath.endsWith('/') ? kb.repoPath : `${kb.repoPath}/`
  if (!filePath.startsWith(root) || !filePath.endsWith('.md')) {
    return null
  }
  const rel = filePath.slice(root.length).replace(/\.md$/, '')
  return { documentId: `${kb.id}:${rel}`, anchor: '', label: basename(rel) }
}

// The caller named a plugin-KB that route B cannot serve — not registered, or registered but without a
// CLI mode. **This is an argument error**: the HTTP boundary answers 400 for it (you got your parameter
// wrong), and the operators should not be disturbed.
export class PluginKbCliRefusedError extends Error {}

// Route B itself cannot get going — the claude binary is missing, or the child process died before it
// emitted its first event. **This is a server-side fault**: the HTTP boundary answers 503 for it (the
// server is missing something), the same approach as TranslationUnavailableError.
//
// The two types are kept apart because **the two sentences are addressed to two different people**: the
// operators who see "binary not found" go and fix the deployment, the caller who sees "unknown knowledge
// base" goes and checks their own kb id. Merging them into a single error means making both sides rule
// the other one out first — and that is exactly the kind of "no one can say what actually went wrong"
// that this fix is meant to eliminate.
export class PluginKbCliUnavailableError extends Error {}

// Route B entry (design 2026-07-15 §5). Streams the native pk CLI for a registered CLI-capable plugin-KB,
// remembering threadId → claude session id for native --resume.
//
// **REFUSES anything it cannot serve; it never answers from another corpus** (human ruling 2026-08-04).
// It used to fall back to route A over the MAIN corpus with nothing but a `logger.warn` — a caller who
// asked for plugin KB X received an answer built from a *different corpus*, with real hits and
// real-looking citations, while the AnswerEvent stream said nothing and the UI's KB selector still read
// X. That is design §6.1's most severe failure mode with a *higher* confidence signal attached to wrong
// provenance: worse than the degraded-retrieval class, which only under-reports quality. The cost is
// accepted and named: a caller who would previously have received a roughly-useful answer now receives
// nothing.
//
// The `!bin` half was the likelier production trigger and the worse one: an unknown kbId is one caller
// getting one wrong answer, but a missing claude binary on a deploy meant **every** plugin-KB question
// answered from the main corpus, indefinitely, at one WARN line per request.
//
// Not a `DegradedReason` (deliberately): that enum names retrieval *quality*, not corpus *identity*, and
// it is mirrored by hand in `frontend/src/kb/degraded.ts` under a drift test that pins it to whatever
// the backend enum holds (five members as of `'not-observed'`). Refusal sidesteps the question rather
// than smuggling a corpus-identity reason into that list.
export class PluginKbCliAnswerService {
  private readonly logger = new Logger('PluginKbCli')
  // claude session ids, keyed by user + KB + the client's threadId (WP-41.28). The threadId alone is
  // client-supplied, so keying on it let any user resume another user's session. Bounded the way
  // `KbSearchService.cache` is: a hard cap (oldest-inserted entry goes first, a Map keeps insertion
  // order) plus an idle TTL checked on read and swept on write. In memory, one process.
  private readonly sessions = new Map<string, { id: string; at: number }>()

  // `fallback` used to be the third constructor argument and is **gone on purpose**, not merely unused:
  // as long as this class holds a route-A generator, "just degrade to it" stays one line away, and every
  // call site now has to fail to compile rather than silently keep passing one.
  constructor(
    private readonly registry: PluginKb[],
    private readonly binFinder: () => string | null,
    private readonly streamerFactory: typeof createPluginKbCliStreamer = createPluginKbCliStreamer,
    private readonly limits: { maxSessions: number; ttlMs: number; now: () => number } = {
      maxSessions: MAX_CLI_SESSIONS,
      ttlMs: CLI_SESSION_TTL_MS,
      now: Date.now,
    },
  ) {}

  private sessionKey(username: string, kbId: string, threadId: string): string {
    return `${username}\u0000${kbId}\u0000${threadId}`
  }

  sessionFor(username: string, kbId: string, threadId: string): string | undefined {
    const key = this.sessionKey(username, kbId, threadId)
    const entry = this.sessions.get(key)
    if (!entry) {
      return undefined
    }
    if (this.limits.now() - entry.at > this.limits.ttlMs) {
      this.sessions.delete(key)
      return undefined
    }
    return entry.id
  }

  private rememberSession(username: string, kbId: string, threadId: string, id: string): void {
    const now = this.limits.now()
    for (const [k, v] of this.sessions) {
      if (now - v.at > this.limits.ttlMs) {
        this.sessions.delete(k)
      }
    }
    const key = this.sessionKey(username, kbId, threadId)
    this.sessions.delete(key) // re-insert so a refreshed session counts as newest
    while (this.sessions.size >= this.limits.maxSessions) {
      const oldest = this.sessions.keys().next().value
      if (oldest === undefined) {
        break
      }
      this.sessions.delete(oldest)
    }
    this.sessions.set(key, { id, at: now })
  }

  // Route B's admission check; "can this request be served at all" has this one criterion and no other.
  // **public and synchronous** on purpose: the HTTP boundary has to answer both kinds of refusal before
  // it promises an SSE 200 (once 200 + text/event-stream is on the wire, all that is left to say is one
  // frame inside the stream, and that is no longer a refusal); `generate` calls it itself, so there is
  // no caller that can get around it.
  //
  // `kbId` is typed `string | undefined` because the HTTP body it comes from can omit it, and the
  // fourth way this route was silently substituting the corpus was exactly that: `cliMode: true` with
  // **no** `kb` fell out of the caller's `cliMode && kb` test and answered route A over the MAIN
  // corpus without a word. That is the same defect the human ruled on three times, one condition
  // further out, so it gets the same answer — refuse, name the argument — rather than a fourth
  // bespoke fallback. Taking the widened type here (instead of testing for it at the HTTP boundary)
  // keeps this method the ONE admission judge the comment above claims it is.
  requireCliRoute(kbId: string | undefined): { kb: PluginKb; bin: string } {
    if (kbId === undefined || kbId.trim() === '') {
      throw new PluginKbCliRefusedError(
        `kb.ask: cliMode was requested without a "kb" — CLI mode answers from ONE plugin KB's own ` +
          `repository, so there is no default to fall back to${this.cliChoices()}`,
      )
    }
    const kb = this.registry.find((k) => k.id === kbId)
    if (!kb) {
      throw new PluginKbCliRefusedError(`kb.ask: unknown plugin KB "${kbId}"${this.cliChoices()}`)
    }
    if (!kb.modes.includes('cli')) {
      throw new PluginKbCliRefusedError(
        `kb.ask: plugin KB "${kbId}" has no CLI mode${this.cliChoices()}`,
      )
    }
    // Route B drives the native claude CLI with its session resume; under KB_ANSWER_PROVIDER=opencode
    // there is no such session, so it reports unavailable (the controller answers 503; nothing is
    // substituted in its place).
    if (process.env.KB_ANSWER_PROVIDER === 'opencode') {
      throw new PluginKbCliUnavailableError(
        `kb.ask: CLI mode for plugin KB "${kbId}" is unavailable — KB_ANSWER_PROVIDER=opencode has no claude CLI session`,
      )
    }
    // Arguments first, environment second: the other way round, a single "binary not installed" would
    // report a mistyped kb id as a deployment problem too, so the operators go and check the deployment
    // while the caller believes they did nothing wrong — both of them fixing something that is not there.
    const bin = this.binFinder()
    if (!bin) {
      throw new PluginKbCliUnavailableError(
        `kb.ask: CLI mode for plugin KB "${kbId}" is unavailable — the claude binary was not found on this server`,
      )
    }
    return { kb, bin }
  }

  // Say "which ones you could have asked for" along with the refusal, following docs.route's closed-enum
  // refusal (`task must be one of …`): reporting only "you got it wrong" and not "what a right one looks
  // like" leaves the caller nothing but guessing. What is listed is the id level,
  // **never the repoPath** — the same level as the display subset that GET /api/kb/plugin-kbs already
  // exposes.
  private cliChoices(): string {
    const ids = this.registry.filter((k) => k.modes.includes('cli')).map((k) => k.id)
    return ids.length > 0
      ? ` (CLI mode is available for: ${ids.join(', ')})`
      : ' (no plugin KB is registered for CLI mode)'
  }

  async *generate(
    question: string,
    username: string,
    kbId: string,
    threadId?: string,
    limit?: number,
    signal?: AbortSignal,
  ): AsyncIterable<AnswerEvent> {
    const { kb, bin } = this.requireCliRoute(kbId)

    const stream = this.streamerFactory({ bin, repoPath: kb.repoPath })
    const resumeSessionId = threadId ? this.sessionFor(username, kbId, threadId) : undefined
    const onSession = (id: string): void => {
      if (threadId) {
        this.rememberSession(username, kbId, threadId, id)
      }
    }

    const iterator = stream({ question, resumeSessionId, onSession, signal })[
      Symbol.asyncIterator
    ]()
    // Dying before the first event = the child process never came up at all. This tier likewise
    // **does not switch the corpus**: a failed spawn and a missing binary are the same thing to the
    // caller (route B is unavailable), and standing the main corpus in for it would only make the caller
    // believe it had reached pk. A failure after that means the stream has already begun, which counts as
    // an interruption rather than a substitution.
    // The reason goes into the server-side log only: originals like `spawn /usr/local/bin/claude ENOENT`
    // carry server-side absolute paths, and this message travels to the caller by way of the audit detail
    // and the HTTP body — following DocsService.read's ENOENT rewrite.
    try {
      let first: IteratorResult<AnswerEvent>
      try {
        first = await iterator.next()
      } catch (err) {
        this.logger.error(`CLI mode failed before its first event for kb="${kbId}": ${String(err)}`)
        throw new PluginKbCliUnavailableError(
          `kb.ask: CLI mode for plugin KB "${kbId}" failed to start`,
        )
      }
      const citations: AnswerCitation[] = []
      const seen = new Set<string>()
      const flushBeforeDone = function* (): Generator<AnswerEvent> {
        if (citations.length > 0) {
          yield { type: 'citations', citations }
        }
      }
      while (!first.done) {
        const ev = first.value
        if (ev.type === 'reading' && !seen.has(ev.documentId)) {
          seen.add(ev.documentId)
          const cite = readPathToCitation(kb, ev.documentId)
          if (cite) {
            citations.push(cite)
          }
        }
        if (ev.type === 'done') {
          yield* flushBeforeDone()
        }
        yield ev
        first = await iterator.next()
      }
    } finally {
      // An early stop by the consumer must not leave the inner generator suspended holding a CLI slot.
      await iterator.return?.()
    }
  }
}
