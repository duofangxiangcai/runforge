import type { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import type { Readable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { CLI_GATE, gateFor } from '../../model-http/call-gate'
import type { StreamInput, TextStreamFn } from './anthropic-answer-generator'
import {
  DEFAULT_CLAUDE_CLI_TIMEOUTS,
  startClaudeCli,
  type ClaudeCliTimeouts,
} from './claude-cli-process'

// The process mechanics (spawn, stdin, timeouts, kill) live in `./claude-cli-process.ts`, shared
// with the panel's schema-enforced reviewer; re-exported so the callers of this module keep one
// import.
/** @public test-support: re-exported for agentic-answer-generator.spec.ts */
export {
  ClaudeCliTimeoutError,
  DEFAULT_CLAUDE_CLI_TIMEOUTS,
  type ClaudeCliTimeouts,
} from './claude-cli-process'

// A TextStreamFn backed by the LOCAL `claude` (Claude Code) CLI, run headless. This lets the backend
// generate answers via the machine's logged-in subscription with NO API key — the backend still
// builds the whole prompt and forwards no user identity (spec §6 unchanged); the model leg is just a
// local subprocess instead of an HTTPS call. It plugs into the same AnthropicAnswerGenerator (which
// only depends on TextStreamFn), so grounding / [n] citations / fallback are all reused.
//
// Isolation (spec addendum): run in a neutral cwd, replace the system prompt wholesale, disable tools,
// and drop all setting sources so the user's SessionStart hooks (e.g. superpowers) don't inject
// context or burn tokens. Auth lives in credentials/keychain, not settings, so it still authenticates.

// Pure parser for one stream-json NDJSON line → the assistant text delta, or null for anything else
// (system/hook/result/assistant/message_stop lines, blanks, malformed JSON). Never throws.
export function claudeTextDelta(line: string): string | null {
  const trimmed = line.trim()
  if (!trimmed) {
    return null
  }
  try {
    const obj = JSON.parse(trimmed) as {
      type?: string
      event?: { type?: string; delta?: { type?: string; text?: string } }
    }
    if (
      obj.type === 'stream_event' &&
      obj.event?.type === 'content_block_delta' &&
      obj.event.delta?.type === 'text_delta' &&
      typeof obj.event.delta.text === 'string'
    ) {
      return obj.event.delta.text
    }
    return null
  } catch {
    return null
  }
}

// With tools unlocked the CLI runs several model turns, and the text of a turn that ends in a tool
// call is narration ("Let me look at the page"), not the answer. `generateInWorkspace` concatenates
// every delta, so that narration landed in front of the final JSON and the answer no longer parsed
// (UC-S6-5 case 002). Text is therefore held per turn and released only when the turn ended without a
// tool_use block: what is left is the last turn's text, i.e. the CLI's own `result`.
// Takes one stream-json line at a time and returns the text to emit now, or null.
export function claudeFinalTurnText(): (line: string) => string | null {
  let held = ''
  let toolTurn = false
  return (line) => {
    const delta = claudeTextDelta(line)
    if (delta !== null) {
      held += delta
      return null
    }
    let type: string | undefined
    let blockType: string | undefined
    try {
      const obj = JSON.parse(line.trim()) as {
        type?: string
        event?: { type?: string; content_block?: { type?: string } }
      }
      if (obj.type === 'stream_event') {
        type = obj.event?.type
        blockType = obj.event?.content_block?.type
      }
    } catch {
      return null
    }
    if (type === 'message_start') {
      held = ''
      toolTurn = false
    } else if (type === 'content_block_start' && blockType === 'tool_use') {
      toolTurn = true
    } else if (type === 'message_stop') {
      const out = toolTurn || held === '' ? null : held
      held = ''
      toolTurn = false
      return out
    }
    return null
  }
}

// Which of the CLI's native tools to unlock, and which directories to bring into the accessible
// range. All empty by default = today's behaviour (all tools off).
// Unlocking tools and unlocking setting sources are **two separable things**: this type only covers
// the former, `--setting-sources ''` stays constant, and the user's SessionStart hooks still cannot
// inject anything.
export interface ClaudeToolAccess {
  allowedTools?: string[]
  // Explicit deny list. **Necessary, not redundant**: measured (2026-08-11, CLI 2.1.227) that
  // `--allowedTools` is only a permission allowlist and does not unload the tools — Bash/Write/Edit
  // are still there in the `init` event, and the model can see them. So the hardest gate, "this tool
  // does not exist", is in fact "denied" on the CLI path; this spells that out explicitly.
  disallowedTools?: string[]
  addDirs?: string[]
}

// Pure builder for the isolated, no-settings headless arg list (prompt itself is piped via stdin, so
// it never appears on the command line). Tools stay off and no directories are added unless `access`
// opts in.
export function claudeArgs(model: string, system: string, access: ClaudeToolAccess = {}): string[] {
  const args = [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--model',
    model,
    '--allowedTools',
    (access.allowedTools ?? []).join(','),
    '--setting-sources',
    '',
    '--system-prompt',
    system,
  ]
  // An empty array is **not** appended: the CLI reads `--disallowedTools ''` as one empty rule, whose
  // meaning differs from "there is no deny list". By contrast, the `--allowedTools` entry is always
  // appended (an empty string means "allow nothing" there, which is exactly the default behaviour).
  if ((access.disallowedTools ?? []).length > 0) {
    args.push('--disallowedTools', (access.disallowedTools ?? []).join(','))
  }
  for (const dir of access.addDirs ?? []) {
    args.push('--add-dir', dir)
  }
  return args
}

export interface ClaudeCliConfig extends ClaudeToolAccess {
  bin: string
  model: string
  cwd?: string
  env?: NodeJS.ProcessEnv
  // Injectable for tests; defaults to node:child_process spawn.
  spawnFn?: typeof spawn
  timeouts?: ClaudeCliTimeouts
}

// Read the CLI's stdout to its end and yield the answer text each NDJSON line carries.
async function* answerText(
  run: ReturnType<typeof startClaudeCli>,
  stdout: Readable,
  allowedTools: ClaudeToolAccess['allowedTools'],
): AsyncGenerator<string> {
  // Decoded across chunk boundaries: a multi-byte character split between two chunks would
  // otherwise reach the answer as two replacement characters.
  const decoder = new StringDecoder('utf8')
  const iterator = stdout[Symbol.asyncIterator]()
  let buffer = ''
  // A tool-less call cannot have narration turns, so it keeps streaming word by word.
  const filter = (allowedTools ?? []).length > 0 ? claudeFinalTurnText() : null
  const text = (l: string): string | null => (filter ? filter(l) : claudeTextDelta(l))
  for (;;) {
    const next = await run.bounded(iterator.next())
    if (next.done) {
      break
    }
    // Output means the call is working, so the silence clock starts again.
    run.touch()
    buffer += typeof next.value === 'string' ? next.value : decoder.write(next.value as Buffer)
    let nl: number
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const chunk = text(buffer.slice(0, nl))
      buffer = buffer.slice(nl + 1)
      if (chunk) {
        yield chunk
      }
    }
  }
  const tail = text(buffer + decoder.end())
  if (tail) {
    yield tail
  }
}

export function createClaudeCliStreamer(config: ClaudeCliConfig): TextStreamFn {
  return async function* ({ system, userText }: StreamInput): AsyncIterable<string> {
    const slot = await gateFor(CLI_GATE).acquire('interactive')
    // The outer `finally` returns the slot on every exit path, a consumer that walks away included.
    try {
      const run = startClaudeCli({
        bin: config.bin,
        args: claudeArgs(config.model, system, {
          allowedTools: config.allowedTools,
          disallowedTools: config.disallowedTools,
          addDirs: config.addDirs,
        }),
        stdin: userText,
        cwd: config.cwd ?? tmpdir(),
        budget: config.timeouts ?? DEFAULT_CLAUDE_CLI_TIMEOUTS,
        stderr: 'ignore',
        spawnFn: config.spawnFn,
        env: config.env,
        signal: slot.signal,
      })
      // `dispose` runs on every exit path, and that includes a consumer that walks away from this
      // generator mid-answer: `return()` runs exactly this `finally`, and a CLI still writing is killed
      // there rather than left generating with nobody draining its stdout.
      try {
        if (run.child.stdout) {
          yield* answerText(run, run.child.stdout, config.allowedTools)
        }
        await run.finish()
      } finally {
        run.dispose()
      }
    } finally {
      slot.release({ ok: true })
    }
  }
}
