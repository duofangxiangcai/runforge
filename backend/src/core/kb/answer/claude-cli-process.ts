import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import type { Readable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { CLI_GATE, gateFor, type CallClass } from '../../model-http/call-gate'

// One run of the local `claude` CLI: spawn it, hand it its input on stdin, bound it in time, and
// leave nothing behind. The answer lane's streamer (`./claude-cli-streamer.ts`) and the panel's
// schema-enforced reviewer (`harness/gate/panel/runner/claude-structured.ts`) read the CLI's output
// in two different ways, and everything else about the process is this one mechanism. It used to be
// written out twice, and the two copies had the same unguarded stdin.

// Every single CLI call has to be bounded. With the tools off, the CLI exits once it has spat out its
// text, which is why nothing went wrong while this did not exist; but once Grep/Glob/Read are
// unlocked, the CLI runs several rounds by itself **inside a single spawn**, and a retrieval that does
// not converge stalls this HTTP request indefinitely. That is not an error, it is a stall, and much
// harder to spot than an error (the same lesson as core/docs/docs-repo.ts).
export class ClaudeCliTimeoutError extends Error {
  constructor(ms: number) {
    super(`claude CLI produced no result within ${ms}ms`)
    this.name = 'ClaudeCliTimeoutError'
  }
}

export interface ClaudeCliTimeouts {
  totalMs: number // The wall clock budget for the whole call (including the CLI's internal tool rounds)
  // How long the call may produce NOTHING before it is killed. Absent keeps the wall clock budget as
  // the only limit, which is what every caller had before and what the answer lane still wants: a
  // person waiting for a sentence is waiting for the whole sentence.
  //
  // It exists because wall clock is the wrong question for a call that writes a document. MEASURED,
  // three times in one afternoon and at three different limits: a repository read at 90s, a page
  // rewritten at 90s, and a page rewritten again at 300s, every one of them streaming steadily when
  // it was killed. A limit that ends a call which is visibly working reports a stall that is not
  // there, and the operator's only move is to raise the number until it stops happening.
  //
  // With it, the two failures separate: a wedged CLI produces nothing and dies at `idleMs`, a call
  // that is working keeps working, and `totalMs` becomes the ceiling that catches the runaway which
  // streams forever.
  idleMs?: number
  // child.kill() only reaches the **child** process. The CLI starts the model request as a grandchild
  // process, and a grandchild that has inherited the pipes can keep the iteration alive longer than
  // SIGKILL (the lesson from harness Task 12). So there is one more master gate outside, with this
  // little bit of grace on top of the child-process one; normally the kill always takes effect first.
  killGraceMs: number
}

// The 90s aligns with the upper edge of "Agentic 20–90 s" in spec §6: going beyond it means the
// retrieval has not converged, and waiting longer will not make things better either.
export const DEFAULT_CLAUDE_CLI_TIMEOUTS: ClaudeCliTimeouts = {
  totalMs: 90_000,
  killGraceMs: 5_000,
}

export interface ClaudeCliStart {
  bin: string
  args: string[]
  /** The whole input, written to stdin and closed. Never on the command line. */
  stdin: string
  cwd: string
  budget: ClaudeCliTimeouts
  /** `pipe` when the caller reads stderr (`runClaudeOnce`), `ignore` when nobody would. */
  stderr: 'pipe' | 'ignore'
  /** Aborting kills the child (the gate closing on shutdown). */
  signal?: AbortSignal
  // Injectable for tests; defaults to node:child_process spawn.
  spawnFn?: typeof spawn
  /**
   * The child's whole environment. A gateway-routed spawn passes `ModelGateway.cliEnv(...)`, an
   * allowlist without any upstream key (R-08, R-72). Absent = the backend's own, which only the outer
   * panel's `runClaudeOnce` (claude-structured.ts) still relies on until slice 2 moves it (K17).
   */
  env?: NodeJS.ProcessEnv
}

/** A started CLI process, for a caller that reads its output itself. */
export interface ClaudeCliRun {
  readonly child: ChildProcess
  /** `work`, or the deadline's ClaudeCliTimeoutError when a limit plus the kill grace passes first. */
  bounded<T>(work: Promise<T>): Promise<T>
  /** Output arrived: the silence clock starts again. A no-op without an idle limit. */
  touch(): void
  /**
   * Waits (bounded) for the process to end, and throws unless it ended well: a timeout first, then a
   * signal, a non-zero exit code, or input the CLI never took. `stderr` is added to the message.
   */
  finish(stderr?: () => string): Promise<void>
  /** Clears every timer, kills a process still running and destroys the pipes. Idempotent. */
  dispose(): void
}

export function startClaudeCli(start: ClaudeCliStart): ClaudeCliRun {
  const spawnFn = start.spawnFn ?? spawn
  const { budget } = start
  const options: SpawnOptions = {
    cwd: start.cwd,
    stdio: ['pipe', 'pipe', start.stderr],
    env: start.env ?? process.env,
  }
  const child = spawnFn(start.bin, start.args, options)

  // Resolve how the process ended, or reject on a spawn error (e.g. ENOENT). `exited` is the same
  // fact seen from `dispose`, which has to know whether there is still a process to kill. It is taken
  // from the `close` event rather than from `child.exitCode` because that event is the one thing a
  // real ChildProcess and the test doubles agree on. The signal is kept: a CLI killed by one has no
  // exit code, and reading that as 0 would report a crash as an answer.
  let exited = false
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.on('error', reject)
      child.on('close', (code: number | null, signal?: NodeJS.Signals | null) => {
        exited = true
        resolve({ code, signal: signal ?? null })
      })
    },
  )
  // Observed here so a spawn error nobody awaits yet is not an unhandled rejection; `finish` still
  // sees it.
  exit.catch(() => undefined)

  // The master gate: when the grandchild has inherited the pipes, SIGKILLing the child does not
  // necessarily end stdout. A promise rejects once, so the first limit to fire is the one the caller
  // hears about, which is what should happen.
  let fail: (err: ClaudeCliTimeoutError) => void = () => undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    fail = reject
  })
  deadline.catch(() => undefined)

  let timedOutAfter: number | null = null
  let killTimer: NodeJS.Timeout | undefined
  let deadlineTimer: NodeJS.Timeout | undefined
  let ceilingKill: NodeJS.Timeout | undefined
  let ceilingDeadline: NodeJS.Timeout | undefined
  const kill = (ms: number): void => {
    timedOutAfter ??= ms
    child.kill('SIGKILL') // A wedged process ignores politer signals
  }
  // Re-armed on every chunk when there is an idle limit, so the clock measures SILENCE rather than
  // work. With no idle limit this is armed once with the wall clock budget.
  const arm = (ms: number): void => {
    clearTimeout(killTimer)
    clearTimeout(deadlineTimer)
    killTimer = setTimeout(() => kill(ms), ms)
    killTimer.unref() // Don't hold jest's worker back from exiting
    deadlineTimer = setTimeout(() => fail(new ClaudeCliTimeoutError(ms)), ms + budget.killGraceMs)
    deadlineTimer.unref()
  }
  const onAbort = (): void => {
    if (!exited) child.kill('SIGKILL')
  }
  const dispose = (): void => {
    clearTimeout(killTimer)
    clearTimeout(deadlineTimer)
    clearTimeout(ceilingKill)
    clearTimeout(ceilingDeadline)
    // A consumer can walk away while the CLI is still writing: an HTTP caller that disconnects
    // mid-answer is the ordinary case. The lines above have just cleared the only timers that would
    // ever have ended that process, so the kill belongs here too: without it the abandoned `claude`
    // keeps generating with nobody draining its stdout. MEASURED 2026-09-18 against the live backend:
    // the abandoned child was still alive long after.
    start.signal?.removeEventListener('abort', onAbort)
    if (!exited) child.kill('SIGKILL')
    // And the pipes: our read ends stay open on a killed child, and nothing would drain them again.
    child.stdout?.destroy()
    child.stderr?.destroy()
  }

  if (start.signal?.aborted) onAbort()
  else start.signal?.addEventListener('abort', onAbort, { once: true })

  arm(budget.idleMs ?? budget.totalMs)
  // The ceiling, armed once and never refreshed, for the call that streams forever. It exists only
  // alongside an idle limit: without one the timers above ARE the ceiling.
  if (budget.idleMs !== undefined) {
    ceilingKill = setTimeout(() => kill(budget.totalMs), budget.totalMs)
    ceilingKill.unref()
    ceilingDeadline = setTimeout(
      () => fail(new ClaudeCliTimeoutError(budget.totalMs)),
      budget.totalMs + budget.killGraceMs,
    )
    ceilingDeadline.unref()
  }

  // A CLI that exits before it has read its input (an unknown flag on an older CLI, an early crash)
  // makes the write fail with EPIPE or EOF, which Node raises as an `error` on stdin. Unlistened,
  // that is an uncaught exception, and it took the whole backend process down with it (reproduced
  // with Node 24 and a 3 MB write). Recorded instead, and reported by `finish` as this call's failure.
  let inputRefused: Error | null = null
  child.stdin?.on('error', (err: Error) => {
    inputRefused ??= err
  })
  try {
    child.stdin?.end(start.stdin)
  } catch (err) {
    // `end` throws synchronously on an already destroyed stdin; no timer may outlive that.
    dispose()
    throw err
  }

  return {
    child,
    bounded: <T>(work: Promise<T>) => Promise.race([work, deadline]),
    touch: () => {
      if (budget.idleMs !== undefined) arm(budget.idleMs)
    },
    finish: async (stderr) => {
      const { code, signal } = await Promise.race([exit, deadline])
      // The order matters: a process we SIGKILLed has a non-zero exit code or a signal, so checking
      // those first would report a timeout as "the CLI crashed", pointing the operators at the CLI
      // instead of at the fact that this call did not converge.
      if (timedOutAfter !== null) throw new ClaudeCliTimeoutError(timedOutAfter)
      if (code === 0 && signal === null && inputRefused === null) return
      const ended = signal !== null ? `was killed by ${signal}` : `exited with code ${code}`
      const input =
        inputRefused === null ? '' : ` without taking its input (${inputRefused.message})`
      const said = stderr?.().trim() ?? ''
      throw new Error(`claude CLI ${ended}${input}${said ? `: ${said}` : ''}`)
    },
    dispose,
  }
}

/**
 * The whole of a stream as text, decoded as UTF-8 across chunk boundaries (a multi-byte character
 * split between two chunks is not two replacement characters), keeping the last `limit` characters.
 */
export async function readText(
  stream: Readable | null | undefined,
  limit: number,
): Promise<string> {
  if (!stream) return ''
  const decoder = new StringDecoder('utf8')
  let text = ''
  for await (const chunk of stream) {
    text += typeof chunk === 'string' ? chunk : decoder.write(chunk as Buffer)
    if (text.length > limit) text = text.slice(-limit)
  }
  return (text + decoder.end()).slice(-limit)
}

/**
 * Run the CLI to its end and answer its whole stdout. Throws ClaudeCliTimeoutError past the budget,
 * and an error carrying the tail of stderr (`stderrLimit` characters) when the CLI did not end well.
 */
export async function runClaudeOnce(
  start: Omit<ClaudeCliStart, 'stderr'> & { callClass?: CallClass },
  limits: { stdout: number; stderr: number },
): Promise<string> {
  const { callClass, ...rest } = start
  const slot = await gateFor(CLI_GATE).acquire(callClass ?? 'interactive')
  let run: ClaudeCliRun | undefined
  try {
    run = startClaudeCli({ ...rest, stderr: 'pipe', signal: slot.signal })
    const [stdout, stderr] = await run.bounded(
      Promise.all([
        readText(run.child.stdout, limits.stdout),
        readText(run.child.stderr, limits.stderr),
      ]),
    )
    await run.finish(() => stderr)
    return stdout
  } finally {
    run?.dispose()
    slot.release({ ok: true })
  }
}
