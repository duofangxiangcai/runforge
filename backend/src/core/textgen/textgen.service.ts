import { Inject, Injectable, Optional, ServiceUnavailableException } from '@nestjs/common'
import {
  GatewayRefusal,
  MODEL_GATEWAY,
  type CallContext,
  type GatewayCallOptions,
  type ModelGateway,
} from '../ai-provider'
import {
  findClaudeBin,
  selectStreamer,
  selectWorkspaceStreamer,
} from '../kb/answer/provider-selection'
import type { TextStreamFn } from '../model-http/chat-stream'

// What a caller is willing to wait for. Two numbers rather than one, because they answer different
// questions: `idleMs` is how long the call may say NOTHING, and `totalMs` is the ceiling that catches
// a call which never stops. A caller that names only the ceiling gets the old behaviour, wall clock
// and nothing else, which is what the answer lane wants: a person waiting for a sentence is waiting
// for the whole sentence.
export interface CallBudget {
  totalMs: number
  idleMs?: number
}

/**
 * What every text call names. `purpose` is required: it is the key of the route the Routes tab
 * assigns, so a call without one has no model (design P§3.11, R-16). The ticket and job run go into
 * the gateway's call context (ledger row, R-46).
 */
export interface TextCall extends Pick<CallContext, 'purpose' | 'ticketId' | 'jobRunId'> {
  budget?: CallBudget
  /** Recorded on the ledger row; distinct from the `agent` bridge label below. */
  agentRef?: CallContext['agent']
  /** The asking in-process agent; reaches the model bridge as `metadata.purpose` only. */
  agent?: string
}

/**
 * A workspace call. A caller that authors rather than reads (station 6) asks for `write`; every
 * other caller keeps the read-only tool surface (`WORKSPACE_TOOLS`).
 */
export interface WorkspaceCall extends Omit<TextCall, 'agent'> {
  write?: boolean
}

const contextOf = ({ purpose, ticketId, jobRunId, agentRef }: TextCall): CallContext => ({
  purpose,
  ...(agentRef === undefined ? {} : { agent: agentRef }),
  ...(ticketId === undefined ? {} : { ticketId }),
  ...(jobRunId === undefined ? {} : { jobRunId }),
})

// A refusal keeps the surface TextGen callers had before the gateway: a 503 they already answer
// (the HTTP routes pass it through, the relay frontend falls back on it), now naming the refusal.
// The typed refusal stays reachable as `cause`.
async function drain(streamer: TextStreamFn, input: Parameters<TextStreamFn>[0]): Promise<string> {
  let out = ''
  try {
    for await (const delta of streamer(input)) out += delta
  } catch (err) {
    if (!(err instanceof GatewayRefusal)) throw err
    throw new ServiceUnavailableException(
      `AI generation is not available: ${err.message} (${err.code})`,
      { cause: err },
    )
  }
  return out
}

// Generic text generation through the model gateway: the purpose a caller names picks the route
// (provider, model, wire), read at every call, so a route changed on the Routes tab reaches the
// next call without a restart. One-shot: it runs the streamer to completion and returns the joined
// text. No grounding/citations (that is KB-specific). §6 holds: only {system, userText} reaches the
// model, no caller identity. A purpose without a usable route is a typed `GatewayRefusal`.
@Injectable()
export class TextGenerationService {
  constructor(
    @Inject(MODEL_GATEWAY) private readonly gateway: ModelGateway,
    // @Optional so Nest doesn't try to DI-resolve this function-typed param: with no provider it
    // injects undefined, and the JS default then applies. Tests pass a fake directly.
    @Optional() private readonly binFinder: () => string | null = findClaudeBin,
  ) {}

  /** Whether the purpose has a route now (key-free, synchronous: the gateway's in-memory routes). */
  available(purpose: string): boolean {
    return !(this.gateway.routeOf({ purpose }) instanceof GatewayRefusal)
  }

  // Whether `generateInWorkspace` can run for this purpose at all: the model reads files, so it runs
  // as a local `claude` CLI process, which needs the binary and a route on the `anthropic` or `cli`
  // wire. A second method rather than `available()`, because a route on the `openai` wire satisfies
  // the first and cannot serve this one, and a caller guarding on the first would turn a missing
  // setting into a rejected promise at the point where it was about to write a page.
  workspaceAvailable(purpose: string): boolean {
    const route = this.gateway.routeOf({ purpose })
    return (
      !(route instanceof GatewayRefusal) && route.wire !== 'openai' && this.binFinder() !== null
    )
  }

  // `budget` is the caller's own wall clock and silence budget for the whole call. MEASURED, which is
  // why it exists: the documentation agent authors a whole page through this method, and a repair
  // round that rewrites a 6.8 KB page ran past the answer lane's default and failed the request.
  async generate(system: string, userText: string, call: TextCall): Promise<string> {
    const opts: GatewayCallOptions = call.budget
      ? {
          deadlineMs: call.budget.totalMs,
          ...(call.budget.idleMs === undefined ? {} : { idleMs: call.budget.idleMs }),
        }
      : {}
    return drain(selectStreamer(this.gateway, contextOf(call), opts, this.binFinder), {
      system,
      userText,
      ...(call.agent ? { purpose: call.agent } : {}),
    })
  }

  // Generates inside some directory: the model uses the CLI's own Read/Grep/Glob to work through
  // that directory before answering. Not memoized: every session has a different directory, and
  // caching a streamer bound to one directory would feed the previous session's workspace to the
  // next one.
  async generateInWorkspace(
    system: string,
    userText: string,
    dir: string,
    call: WorkspaceCall,
  ): Promise<string> {
    const streamer = selectWorkspaceStreamer(
      this.gateway,
      contextOf(call),
      dir,
      { totalMs: call.budget?.totalMs, idleMs: call.budget?.idleMs, write: call.write },
      this.binFinder,
    )
    return drain(streamer, { system, userText })
  }
}
