import { errorMessage } from '../util/error-message'
import type { ChatResult, ModelCallError } from './chat-stream'
import { parseTurn } from './tool-turn'

/**
 * The backend-run tool loop over a text-only model transport: the model answers `TURN_SCHEMA`
 * (`./tool-turn.ts`), content plus the tool calls it wants; the loop runs those calls, folds call
 * and result into the transcript, and asks again until an answer names no call. Extracted from the
 * review panel's lookup runner (`harness/gate/panel/runner/http-tools.ts`), whose budget rules it
 * keeps: one wall-clock budget `totalMs`, lookups stop `closingReserveShare` of it before the end,
 * and after `maxToolTurns` turns that called tools one closing turn offers none, so a loop always
 * ends in an answer.
 *
 * It imports nothing from Nest, `pg`, `core/db` or `advisors/` (the module ships in the runner
 * build through `harness/runner/inner-panel-cli.ts`, and `tool-loop.spec.ts` pins it), and the
 * caller's prompt stays the caller's: `LoopSend` gets the tool offer and the transcript and puts
 * its own system and user text around them.
 */

/** One read-only lookup a loop may make. `run` answers text; a throw becomes an error result. */
export interface LoopTool {
  name: string
  description: string
  /** The JSON schema of `run`'s arguments, shown to the model as is. */
  parameters: Record<string, unknown>
  /**
   * `signal` fires when the run is aborted or the lookup's time is spent; a tool holding work (a
   * child process, a request) stops it there. Optional, so a tool that ignores it stays valid.
   */
  run(args: Record<string, unknown>, signal?: AbortSignal): Promise<string | LoopToolResult>
}

/**
 * A tool result with where its text came from, for a caller that treats sources apart (the
 * advisors' model guard picks its detectors by `source` and tells a ticket's people from others' by
 * `origin`). The loop reads `text` as it reads a plain string answer and hands the rest on in
 * `LoopMessage`.
 */
export interface LoopToolResult {
  text: string
  source?: string
  origin?: string
}

export interface LoopLimits {
  /** The wall-clock budget of the whole loop, counted from the first call. */
  totalMs: number
  /** Caps one model call; a call cut at it while budget is left is asked again in the same turn. */
  callMs?: number
  /** Turns that may call tools. After them comes one closing turn that may not. */
  maxToolTurns: number
  /** Tool calls the whole loop may run; once they are spent, the next turn is the closing one. */
  maxCalls: number
  /** Tool calls one turn may run; the rest are dropped with a transcript line. Unset: no cap. */
  maxCallsPerTurn?: number
  /**
   * The share of the budget lookups may not touch: once the turns and their lookups reach it, the
   * next turn is the closing one, so a loop whose lookups ran long still ends in an answer.
   */
  closingReserveShare: number
}

/** One step of the loop's record: a tool call, its result, or a note on calls not run. */
export interface LoopStep {
  kind: 'call' | 'result' | 'note'
  text: string
}

/**
 * The transcript so far as structured messages, the same content `userText` folds into one string:
 * a call with its parsed arguments, a result with the `source` and `origin` its tool gave, a note.
 * For a caller that sends the turn on as messages rather than as one text.
 */
export type LoopMessage =
  | { kind: 'call'; tool: string; args: Record<string, unknown> }
  | { kind: 'result'; tool: string; text: string; source?: string; origin?: string }
  | { kind: 'note'; text: string }

/**
 * One model call. `index` is the turn (1-based; a call asked again keeps its turn). `system` is the
 * tool offer, empty on the closing turn, which offers none; `userText` is the transcript so far,
 * ending in `[assistant]`; `messages` is that transcript structured. The caller puts its own prompt around both, asks for `TURN_SCHEMA`, and
 * throws for an answer it cannot use (one cut at its length limit). A call cut at `deadlineMs`
 * rejects with a `ModelCallError` whose `timedOut` is set; `signal` fires when the run is aborted.
 */
export type LoopSend = (
  turn: {
    index: number
    system: string
    userText: string
    closing: boolean
    messages: readonly LoopMessage[]
  },
  deadlineMs: number,
  signal: AbortSignal,
) => Promise<ChatResult>

export interface LoopOutcome {
  /** The answer's content; a JSON object nested in "content" comes back as its JSON text. */
  answer: string
  turns: number
  calls: number
  steps: LoopStep[]
}

export interface LoopHooks {
  /** Each step as it is recorded, for a caller that reports progress while the loop runs. */
  onStep?(step: LoopStep): void
  /**
   * Whether a reply that names no tool call is the final answer; without it every such reply is.
   * A reply it rejects on a turn that may still call tools goes back to the model once, with a
   * nudge, instead of ending the loop: a model that announced its next lookups and named none
   * gets one more turn to make them.
   */
  isAnswer?(answer: string): boolean
  /** A call cut at `callMs` and asked again; the loop itself logs nothing. */
  warn?(message: string): void
}

/** What one tool result may add to the transcript, in UTF-8 bytes; longer results are cut. */
export const TOOL_RESULT_MAX_BYTES = 20_000

/** What the nudge turn tells the model after a reply `isAnswer` rejected (`LoopHooks.isAnswer`). */
export const NO_CALL_NUDGE =
  'That reply named no tool call and is not the final answer. Call the tools you meant to call, ' +
  'or give the final answer in the form the instructions describe.'

/** The budget ran out before an answer; the caller names the loop in its own message. */
export class LoopBudgetError extends Error {
  constructor(
    readonly totalMs: number,
    readonly turns: number,
  ) {
    super(`used up its ${totalMs} ms in ${turns} turns`)
    this.name = 'LoopBudgetError'
  }
}

/**
 * Runs the loop to an answer. Rejects with an `AbortError`-named error once `signal` fires (before
 * a call, after one, or while a tool runs: the tool's own signal fires with it), with
 * `LoopBudgetError` when the budget ends first, and with whatever `send` throws otherwise. A tool
 * that throws or overruns gives its error as the result: a failed lookup is a fact for the model to
 * weigh, not a reason to lose the run.
 */
export async function runToolLoop(
  send: LoopSend,
  tools: readonly LoopTool[],
  limits: LoopLimits,
  signal: AbortSignal,
  hooks: LoopHooks = {},
): Promise<LoopOutcome> {
  const { totalMs, callMs, maxToolTurns, maxCalls, closingReserveShare } = limits
  const perTurn = limits.maxCallsPerTurn ?? Number.POSITIVE_INFINITY
  const byName = new Map(tools.map((t) => [t.name, t]))
  const offer = [
    'You may call read-only lookup tools; the caller runs them and shows you what they',
    'return. Available tools (JSON schema of their arguments):',
    JSON.stringify(
      tools.map(({ name, description, parameters }) => ({ name, description, parameters })),
    ),
  ].join('\n')
  const steps: LoopStep[] = []
  const transcript: string[] = []
  const messages: LoopMessage[] = []
  const record = (step: LoopStep, line: string, message: LoopMessage): void => {
    transcript.push(line)
    messages.push(message)
    steps.push(step)
    hooks.onStep?.(step)
  }
  const note = (text: string): void => record({ kind: 'note', text }, text, { kind: 'note', text })
  const started = Date.now()
  const lookupsEnd = started + totalMs - Math.floor(totalMs * closingReserveShare)
  let calls = 0
  let nudged = false
  for (let turn = 1; ; turn++) {
    const closing = turn > maxToolTurns || calls >= maxCalls || Date.now() >= lookupsEnd
    const sent = {
      index: turn,
      system: closing ? '' : offer,
      userText: [...transcript, '[assistant]'].join('\n\n'),
      closing,
      messages: [...messages],
    }
    const result = await sendTurn(send, sent, signal, { turn, totalMs, callMs, started, hooks })
    throwIfAborted(signal)
    // The closing turn offers no tool, so a call it names anyway is dropped, as is any tool the
    // loop was not given.
    const parsed = parseTurn(result.text, closing ? [] : [...byName.keys()])
    if (parsed.toolCalls.length === 0) {
      const answer = finalAnswer(parsed.content, result.text)
      if (!closing && !nudged && hooks.isAnswer && !hooks.isAnswer(answer)) {
        nudged = true
        note(`[reply without a tool call]\n${answer.slice(0, 2000)}\n${NO_CALL_NUDGE}`)
        continue
      }
      return { answer, turns: turn, calls, steps }
    }
    // The lookups draw on the budget up to the closing reserve: a tool that has not answered by
    // then gives an error result, and the next turn is the closing one.
    const budget = lookupsEnd - Date.now()
    const named = parsed.toolCalls.length
    if (budget <= 0) {
      note(`[tool calls not run] ${named} calls: the time for lookups is spent`)
      continue
    }
    const left = maxCalls - calls
    const run = parsed.toolCalls.slice(0, Math.min(perTurn, left))
    const results = await Promise.all(
      run.map((c) => runTool(byName.get(c.function.name)!, c.function.arguments, budget, signal)),
    )
    run.forEach((c, i) => {
      calls++
      const tool = c.function.name
      const call = `${tool} ${c.function.arguments}`
      const { text } = results[i]
      record({ kind: 'call', text: call }, `[tool call ${calls}] ${call}`, {
        kind: 'call',
        tool,
        args: JSON.parse(c.function.arguments) as Record<string, unknown>,
      })
      record(
        { kind: 'result', text },
        `[tool result ${calls}]\n${text}`,
        resultMessage(tool, results[i]),
      )
    })
    const dropped = named - run.length
    if (dropped > 0) {
      note(
        `[tool calls dropped] ${dropped} of ${named} calls were not run: ` +
          droppedReason(perTurn, left, maxCalls),
      )
    }
  }
}

// The answer of a turn that calls no tool: its content, or the content of an object answer when the
// parsed content is blank.
function finalAnswer(content: string, text: string): string {
  return content.trim() === '' ? (objectContent(text) ?? '') : content
}

// One turn's model call, asked again while it is cut at its own cap with budget left.
async function sendTurn(
  send: LoopSend,
  sent: Parameters<LoopSend>[0],
  signal: AbortSignal,
  t: { turn: number; totalMs: number; callMs?: number; started: number; hooks: LoopHooks },
): Promise<ChatResult> {
  let result: ChatResult | undefined
  while (result === undefined) {
    throwIfAborted(signal)
    const remaining = t.totalMs - (Date.now() - t.started)
    if (remaining <= 0) throw new LoopBudgetError(t.totalMs, t.turn - 1)
    const deadlineMs = Math.min(remaining, t.callMs ?? remaining)
    try {
      result = await send(sent, deadlineMs, signal)
    } catch (err) {
      throwIfAborted(signal)
      // Cut at its own cap with budget left: the same turn is asked again. Any other failure,
      // and a cut at the end of the budget, ends the loop.
      if (!(cutAtDeadline(err) && deadlineMs < remaining)) throw err
      t.hooks.warn?.(
        `turn ${t.turn}: ${errorMessage(err)}; asking again with ` +
          `${remaining - deadlineMs} ms of the budget left`,
      )
    }
  }
  return result
}

// A tool result as a transcript message, with the `source` and `origin` its tool gave.
function resultMessage(tool: string, { text, source, origin }: LoopToolResult): LoopMessage {
  return {
    kind: 'result',
    tool,
    text,
    ...(source === undefined ? {} : { source }),
    ...(origin === undefined ? {} : { origin }),
  }
}

// Why calls named in a turn were not run: the per-turn cap, or the run's calls are spent.
function droppedReason(perTurn: number, left: number, maxCalls: number): string {
  return perTurn <= left
    ? `at most ${perTurn} run per turn`
    : `the ${maxCalls} calls of the run are spent`
}

/** One tool's result as transcript text: capped, and an error instead of a rejection or a hang. */
async function runTool(
  tool: LoopTool,
  args: string,
  budgetMs: number,
  signal: AbortSignal,
): Promise<LoopToolResult> {
  const timeUp = new AbortController()
  const timer = setTimeout(() => timeUp.abort(new Error('timed out')), Math.max(0, budgetMs))
  const toolSignal = AbortSignal.any([signal, timeUp.signal])
  let onStop = (): void => {}
  const stopped = new Promise<never>((_, reject) => {
    onStop = () => reject(toolSignal.reason)
    if (toolSignal.aborted) onStop()
    else toolSignal.addEventListener('abort', onStop, { once: true })
  })
  // The race may settle on the tool first; a later stop then has nobody waiting on it.
  stopped.catch(() => undefined)
  try {
    // `parseTurn` hands the arguments on as the JSON of an object, never anything else.
    const parsedArgs = JSON.parse(args) as Record<string, unknown>
    const out = await Promise.race([tool.run(parsedArgs, toolSignal), stopped])
    return typeof out === 'string' ? { text: capped(out) } : { ...out, text: capped(out.text) }
  } catch (err) {
    // An aborted run ends the loop; only the lookup's own failure becomes its result.
    throwIfAborted(signal)
    return { text: capped(`error: ${errorMessage(err)}`) }
  } finally {
    clearTimeout(timer)
    toolSignal.removeEventListener('abort', onStop)
  }
}

/** Throws an `AbortError`-named error, carrying the abort reason as its cause, once `signal` fired. */
function throwIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return
  const err = new Error(`the tool loop was aborted: ${errorMessage(signal.reason)}`, {
    cause: signal.reason,
  })
  err.name = 'AbortError'
  throw err
}

/**
 * A `ModelCallError` cut at its deadline, read by its fields rather than `instanceof`: the class
 * lives in `./chat-stream.ts`, which imports Nest, and this module imports no value from it.
 */
function cutAtDeadline(err: unknown): boolean {
  return err instanceof Error && (err as Partial<ModelCallError>).timedOut === true
}

/**
 * The answer a model nested as an OBJECT in "content", as JSON text; `undefined` when it did not.
 * `parseTurn` reads only string content (OCR's shape), so such an answer would arrive blank. The
 * schema is not strict and a provider that refused `response_format` gets none, so the nesting
 * does happen.
 *
 * It parses a string it was handed and reads nothing, so it has no failure to report: an answer that
 * is not JSON holds no nested answer, the same `undefined` as JSON without one, and the caller then
 * reads the answer as blank, which is what such an answer is (`read-outcome.spec.ts` lists it).
 */
function objectContent(answer: string): string | undefined {
  try {
    const obj = JSON.parse(
      answer.slice(answer.indexOf('{'), answer.lastIndexOf('}') + 1),
    ) as unknown
    const content = (obj as Record<string, unknown> | null)?.content
    return typeof content === 'object' && content !== null ? JSON.stringify(content) : undefined
  } catch {
    return undefined
  }
}

/**
 * `text` within `TOOL_RESULT_MAX_BYTES`, saying where it was cut: a result that ends silently reads
 * to the model as the whole of it, and only the marker tells it that more exists.
 */
function capped(text: string): string {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= TOOL_RESULT_MAX_BYTES) return text
  // A cut inside a multi-byte character decodes to U+FFFD; that half character is dropped.
  const kept = bytes
    .subarray(0, TOOL_RESULT_MAX_BYTES)
    .toString('utf8')
    .replace(/\uFFFD$/, '')
  return `${kept}\n… (cut: ${TOOL_RESULT_MAX_BYTES} of ${bytes.length} bytes shown)`
}
