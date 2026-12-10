import { spawn, type SpawnOptions } from 'node:child_process'
import type { Readable } from 'node:stream'
import { CLI_GATE, gateFor } from '../../model-http/call-gate'
import type { AnswerEvent } from './answer.types'

// Pure NDJSON-line parser for the pk CLI's `--output-format stream-json --include-partial-messages`
// output. Text streams from partial `stream_event`/`text_delta`; tool activity comes from the COMPLETE
// `assistant` line's tool_use blocks (whole, already-parsed `input`), so the two never double-count.
// Tolerant by design — anything unrecognised yields no events (a garbled line can never wedge a stream).
export interface ParsedLine {
  events: AnswerEvent[]
  sessionId?: string
}

interface ToolUseBlock {
  type: 'tool_use'
  name?: string
  input?: Record<string, unknown>
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined
}

// Map one tool_use block to a progress event (or null to drop it).
function toolEvent(block: ToolUseBlock): AnswerEvent | null {
  const input = block.input ?? {}
  if (block.name === 'Read') {
    const path = str(input.file_path) ?? str(input.path)
    return path ? { type: 'reading', documentId: path } : null
  }
  if (block.name === 'Task') {
    const query = str(input.description) ?? str(input.prompt) ?? str(input.subagent_type)
    return query ? { type: 'searching', query } : null
  }
  if (block.name === 'Grep' || block.name === 'Glob') {
    const query = str(input.pattern) ?? str(input.query) ?? block.name
    return { type: 'searching', query }
  }
  return null
}

// The progress events of an `assistant` line's content blocks, in block order.
function toolEvents(content: Array<{ type?: string }>): AnswerEvent[] {
  const events: AnswerEvent[] = []
  for (const block of content) {
    if (block && typeof block === 'object' && block.type === 'tool_use') {
      const ev = toolEvent(block as ToolUseBlock)
      if (ev) {
        events.push(ev)
      }
    }
  }
  return events
}

export function parsePluginKbCliLine(line: string): ParsedLine {
  const trimmed = line.trim()
  if (!trimmed) {
    return { events: [] }
  }
  let obj: {
    type?: string
    session_id?: string
    event?: { type?: string; delta?: { type?: string; text?: string } }
    message?: { content?: Array<{ type?: string }> }
  }
  try {
    obj = JSON.parse(trimmed)
  } catch {
    return { events: [] }
  }
  if (typeof obj !== 'object' || obj === null) {
    return { events: [] }
  }
  const sessionId = str(obj.session_id)
  const events: AnswerEvent[] = []

  if (
    obj.type === 'stream_event' &&
    obj.event?.type === 'content_block_delta' &&
    obj.event.delta?.type === 'text_delta' &&
    typeof obj.event.delta.text === 'string'
  ) {
    events.push({ type: 'token', text: obj.event.delta.text })
  } else if (obj.type === 'assistant' && Array.isArray(obj.message?.content)) {
    events.push(...toolEvents(obj.message.content))
  } else if (obj.type === 'result') {
    events.push({ type: 'done' })
  }

  return sessionId ? { events, sessionId } : { events }
}

export interface PluginKbCliArgsInput {
  pluginDir: string
  allowedTools?: string
  resumeSessionId?: string
}

// Build the headless arg list for CLI mode. Unlike the isolated claude-cli-streamer (tools OFF), route B
// WANTS the plugin's tools/agents: it loads `--plugin-dir` and pre-approves a READ-ONLY allowlist so the
// native pk:research (Task) + its Read/Grep/Glob run without an interactive prompt wedging the -p run.
// Prompt is piped via stdin, so it never lands on the process list. `--permission-mode` is intentionally
// omitted for now — the allowlist is the read-only guarantee; Task 14 confirms/tunes the exact flag live.
export function pluginKbCliArgs(input: PluginKbCliArgsInput): string[] {
  const args = [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--plugin-dir',
    input.pluginDir,
    '--allowedTools',
    input.allowedTools ?? 'Read,Grep,Glob,Task',
  ]
  if (input.resumeSessionId) {
    args.push('--resume', input.resumeSessionId)
  }
  return args
}

const KILL_GRACE_MS = 5_000

export interface PluginKbCliStreamConfig {
  bin: string
  repoPath: string
  allowedTools?: string
  spawnFn?: typeof spawn
}

export interface PluginKbCliStreamInput {
  question: string
  resumeSessionId?: string
  onSession?: (id: string) => void
  signal?: AbortSignal
}

// Read the CLI's NDJSON stdout to its end and yield the mapped events in order; the first session id
// seen goes to `onSession`. No stdout yields nothing.
async function* readCliEvents(
  stdout: Readable | null,
  onSession?: (id: string) => void,
): AsyncGenerator<AnswerEvent> {
  if (!stdout) {
    return
  }
  // String mode, so a multi-byte character straddling a pipe read boundary is buffered
  // across chunks instead of being decoded to U+FFFD on both sides. Without it every
  // Chinese or emoji token that happened to land on a 64 KiB boundary arrived corrupted,
  // and a corrupted byte inside a JSON string took the whole NDJSON line down with it.
  stdout.setEncoding('utf8')
  let sessionReported = false
  let buffer = ''
  for await (const chunk of stdout) {
    buffer += String(chunk)
    let nl: number
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const parsed = parsePluginKbCliLine(buffer.slice(0, nl))
      buffer = buffer.slice(nl + 1)
      if (parsed.sessionId && !sessionReported) {
        sessionReported = true
        onSession?.(parsed.sessionId)
      }
      for (const ev of parsed.events) {
        yield ev
      }
    }
  }
  const tail = parsePluginKbCliLine(buffer)
  if (tail.sessionId && !sessionReported) {
    onSession?.(tail.sessionId)
  }
  for (const ev of tail.events) {
    yield ev
  }
}

// Spawn the pk CLI and yield mapped AnswerEvents. cwd = repoPath so the repo's CLAUDE.md/plugin context
// injects and pk:research triggers natively. Fail-open contract: a non-zero exit BEFORE any event throws
// (caller degrades to route A); once events have flowed, a late error just ends the stream.
export function createPluginKbCliStreamer(
  config: PluginKbCliStreamConfig,
): (input: PluginKbCliStreamInput) => AsyncIterable<AnswerEvent> {
  const spawnFn = config.spawnFn ?? spawn
  return async function* ({ question, resumeSessionId, onSession, signal: callerSignal }) {
    const slot = await gateFor(CLI_GATE).acquire('interactive', { signal: callerSignal })
    // The caller leaving or the gate closing both stop the child.
    const signal = callerSignal ? AbortSignal.any([callerSignal, slot.signal]) : slot.signal
    try {
      const args = pluginKbCliArgs({
        pluginDir: `${config.repoPath}/plugin`,
        allowedTools: config.allowedTools,
        resumeSessionId,
      })
      const options: SpawnOptions = {
        cwd: config.repoPath,
        stdio: ['pipe', 'pipe', 'ignore'],
        env: process.env,
      }
      const child = spawnFn(config.bin, args, options)
      const onAbort = (): void => void child.kill('SIGTERM')
      if (signal.aborted) {
        onAbort()
      } else {
        signal.addEventListener('abort', onAbort, { once: true })
      }

      // The exit promise NEVER rejects — a spawn/runtime 'error' is captured and resolved as a sentinel
      // non-zero code. This keeps the fail-open contract literal (a late 'error' after events have flowed
      // must not throw mid-stream) and avoids a latent unhandled rejection if the consumer breaks early and
      // never awaits it. `destroy()` unblocks the stdout loop so we always reach the resolve.
      let failureMessage: string | null = null
      const exit = new Promise<number>((resolve) => {
        child.on('error', (err: Error) => {
          failureMessage = `plugin-KB claude CLI failed: ${err.message}`
          child.stdout?.destroy()
          resolve(-1)
        })
        child.on('close', (code) => resolve(code ?? 0))
      })
      // The CLI can exit and close its stdin before (or while) the prompt is written — routine for a
      // `-p` run that fails fast. The write then raises EPIPE on the stdin stream, and a stream
      // 'error' with no listener is an uncaught exception: it leaves the generator entirely, past the
      // fail-open contract, and can take the process down instead of degrading to route A. Recorded
      // only as a diagnostic; whether this run degrades is still decided by the exit code below.
      child.stdin?.on('error', (err: Error) => {
        failureMessage ??= `plugin-KB claude CLI stdin error: ${err.message}`
      })
      child.stdin?.end(question)

      let yielded = false
      try {
        try {
          for await (const ev of readCliEvents(child.stdout, onSession)) {
            yielded = true
            yield ev
          }
        } catch (streamErr) {
          // stdout was destroyed/errored — e.g. the process emitted 'error', whose handler destroy()s
          // stdout to unblock this loop (surfacing as ERR_STREAM_PREMATURE_CLOSE). Swallow it; the exit
          // code + failureMessage below decide whether this degrades (nothing streamed) or just ends.
          failureMessage ??= `plugin-KB claude CLI stream error: ${(streamErr as Error).message}`
        }
        const code = await exit
        // Fail-open: only surface a failure when NOTHING streamed (caller degrades to route A). Once events
        // have flowed we swallow a late error/non-zero code and just end the stream.
        if (code !== 0 && !yielded) {
          throw new Error(failureMessage ?? `plugin-KB claude CLI exited with code ${code}`)
        }
      } finally {
        // Kill the child on any exit from this generator — normal return, throw, or an early consumer
        // break (SSE disconnect not routed through `signal`). A kill on an already-exited child is a no-op,
        // so this is safe on the happy path and prevents an orphaned pk subprocess otherwise.
        child.kill('SIGTERM')
        signal.removeEventListener('abort', onAbort)
        // The slot stands for a live process: hold it until the child has exited, and SIGKILL one that
        // ignores SIGTERM after a short grace so it cannot hold the slot forever.
        let grace: ReturnType<typeof setTimeout> | undefined
        await Promise.race([
          exit,
          new Promise<void>((resolve) => {
            grace = setTimeout(() => {
              child.kill('SIGKILL')
              resolve()
            }, KILL_GRACE_MS)
          }),
        ])
        clearTimeout(grace)
      }
    } finally {
      slot.release({ ok: true })
    }
  }
}
