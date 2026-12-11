import { spawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import type { AgentCliPort, AttemptContext } from '../../runtime/agt/agt.types'
import { RUNNER_CONFIG } from './contract'
import { expandLaunch, type ExpandedLaunch } from './refs'
import type { Timing } from './spool'
import { UsageCounter } from './usage'

// Runs the Agent CLI through its AGT adapter (RNR §1.4, L3.3): prompt on stdin, unified events from
// stdout, one usage charge per message, ≤ 3 resumes of a cut turn (never with < 60 s left), the inner
// loop stopped at revision 5, and the runner's own duration Budget (SIGINT at deadline - 30 s, SIGKILL
// at the deadline). The CLI runs under the Agent uid, never the runner's (inv 5).

export interface AgentRunInput {
  adapter: AgentCliPort
  launch: ExpandedLaunch
  context: AttemptContext
  sessionIdShape: string
  innerLoop: 'none' | 'single-reviewer' | 'panel-lanes'
  expand: (l: Parameters<typeof expandLaunch>[0]) => ExpandedLaunch
  cwd: string
  home: string
  deadlineAt: number // epoch ms
  agentUid?: { uid: number; gid: number }
  transcriptFile: string
  timing: Timing
  onProgress: (tokensMetered: number) => void
  onPhase: (phase: 'agent' | 'resuming') => void
  signal?: AbortSignal // SIGTERM: stop the CLI
}

export interface AgentRunOutcome {
  exitCode: number | null
  budgetStop: boolean
  streamCutExhausted: boolean
  zeroTraffic: boolean
  uidFailed: boolean
  spawnError?: string
  resumes: number
  innerRevisions: number
  handedToGates: boolean
  sessionId?: string
  usage: UsageCounter
  agentMs: number
  stderrTail: string
}

interface Once {
  code: number | null
  cutWithoutEnd: boolean
  sawOutput: boolean
  budgetStop: boolean
  innerStopped: boolean
  spawnError?: string
}

export async function runAgent(input: AgentRunInput): Promise<AgentRunOutcome> {
  const started = input.timing.now()
  const usage = new UsageCounter()
  const state = { sessionId: undefined as string | undefined, innerRevisions: 0, stderrTail: '' }
  let launch = input.launch
  let resumes = 0
  let sawAnyOutput = false
  let last: Once
  for (;;) {
    last = await runOnce(input, launch, usage, state)
    sawAnyOutput ||= last.sawOutput
    if (
      input.signal?.aborted ||
      last.spawnError ||
      last.budgetStop ||
      last.innerStopped ||
      !last.cutWithoutEnd
    )
      break
    const remaining = input.deadlineAt - input.timing.now()
    if (
      resumes >= RUNNER_CONFIG.resume.max ||
      remaining < RUNNER_CONFIG.resume.minRemainingSec * 1000 ||
      !state.sessionId
    )
      break
    resumes++
    input.onPhase('resuming')
    launch = input.expand(input.adapter.resumeSpec(state.sessionId, input.context))
    input.onPhase('agent')
  }
  const uidFailed = !!last.spawnError && /EPERM|EACCES/.test(last.spawnError)
  return {
    exitCode: last.code,
    budgetStop: last.budgetStop,
    streamCutExhausted: last.cutWithoutEnd && !last.budgetStop && !last.innerStopped,
    zeroTraffic: !last.spawnError && usage.tokens === 0 && !sawAnyOutput,
    uidFailed,
    ...(last.spawnError ? { spawnError: last.spawnError } : {}),
    resumes,
    innerRevisions: state.innerRevisions,
    handedToGates: last.innerStopped,
    ...(state.sessionId ? { sessionId: state.sessionId } : {}),
    usage,
    agentMs: input.timing.now() - started,
    stderrTail: state.stderrTail,
  }
}

const SESSION_KEYS = ['session_id', 'sessionID', 'sessionId']

function sessionIdOf(line: string, shape: RegExp): string | undefined {
  try {
    const v = JSON.parse(line) as Record<string, unknown>
    for (const k of SESSION_KEYS) {
      const s = v?.[k] ?? (v?.part as Record<string, unknown> | undefined)?.[k]
      if (typeof s === 'string' && shape.test(s)) return s
    }
  } catch {
    // not JSON: no session id on this line
  }
  return undefined
}

function runOnce(
  input: AgentRunInput,
  launch: ExpandedLaunch,
  usage: UsageCounter,
  state: { sessionId?: string; innerRevisions: number; stderrTail: string },
): Promise<Once> {
  return new Promise((resolve) => {
    const shape = new RegExp(input.sessionIdShape)
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: input.home,
      LANG: 'C.UTF-8',
      ...launch.env,
    }
    let child: ReturnType<typeof spawn>
    const o: Once = {
      code: null,
      cutWithoutEnd: false,
      sawOutput: false,
      budgetStop: false,
      innerStopped: false,
    }
    try {
      child = spawn(launch.argv[0], launch.argv.slice(1), {
        cwd: input.cwd,
        env,
        detached: true, // own process group: the stop sequence reaches the CLI's children too
        stdio: ['pipe', 'pipe', 'pipe'],
        ...(input.agentUid ? { uid: input.agentUid.uid, gid: input.agentUid.gid } : {}),
      })
    } catch (e) {
      resolve({ ...o, spawnError: String(e) })
      return
    }
    const timers: NodeJS.Timeout[] = []
    const kill = (sig: string) => {
      try {
        if (child.pid) process.kill(-child.pid, sig as NodeJS.Signals)
      } catch {
        // already gone
      }
    }
    let stopping = false
    const stopSequence = () => {
      if (stopping) return
      stopping = true
      for (const s of input.adapter.stopSequence())
        timers.push(setTimeout(() => kill(s.signal), s.afterMs))
    }
    if (input.signal?.aborted) stopSequence()
    input.signal?.addEventListener('abort', stopSequence, { once: true })
    const stopAt =
      input.deadlineAt - RUNNER_CONFIG.stopBeforeDeadlineSec * 1000 - input.timing.now()
    timers.push(
      setTimeout(
        () => {
          o.budgetStop = true
          stopSequence()
        },
        Math.max(0, stopAt),
      ),
    )
    timers.push(
      setTimeout(
        () => {
          o.budgetStop = true
          kill('SIGKILL')
        },
        Math.max(0, input.deadlineAt - input.timing.now()),
      ),
    )

    const rl = createInterface({ input: child.stdout! })
    rl.on('line', (line) => {
      if (line.trim() === '') return
      o.sawOutput = true
      appendFileSync(input.transcriptFile, line + '\n')
      state.sessionId ??= sessionIdOf(line, shape)
      for (const ev of input.adapter.parseEvent(line)) {
        usage.count(ev)
        if (ev.type === 'stream-cut') o.cutWithoutEnd = true
        if (ev.type === 'turn-end') o.cutWithoutEnd = false
        if (ev.type === 'inner-revision') {
          state.innerRevisions = Math.max(state.innerRevisions, ev.n)
          if (
            input.innerLoop !== 'none' &&
            ev.n >= RUNNER_CONFIG.innerRevisionLimit &&
            !o.innerStopped
          ) {
            // K-020: stop the inner loop and hand the deliverable to the outer gates. A stdin stop is
            // not deliverable (stdin is closed after the prompt), so it degrades to the signal sequence.
            o.innerStopped = true
            stopSequence()
          }
        }
      }
      input.onProgress(usage.tokens)
    })
    child.stderr!.on('data', (c: Buffer) => {
      state.stderrTail = (state.stderrTail + c.toString('utf8')).slice(-4096)
    })
    child.on('error', (e) => {
      for (const t of timers) clearTimeout(t)
      resolve({ ...o, spawnError: String(e) })
    })
    child.on('close', (code) => {
      for (const t of timers) clearTimeout(t)
      resolve({ ...o, code })
    })
    child.stdin!.on('error', () => undefined)
    child.stdin!.end(launch.stdin)
  })
}
