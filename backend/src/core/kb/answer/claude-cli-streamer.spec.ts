import * as callGate from '../../model-http/call-gate'
import { CallGate } from '../../model-http/call-gate'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import {
  claudeTextDelta,
  claudeArgs,
  ClaudeCliTimeoutError,
  createClaudeCliStreamer,
  DEFAULT_CLAUDE_CLI_TIMEOUTS,
} from './claude-cli-streamer'

describe('claudeTextDelta (stream-json line parser)', () => {
  it('extracts the text from a content_block_delta text_delta stream_event', () => {
    const line = JSON.stringify({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'hello' },
      },
    })
    expect(claudeTextDelta(line)).toBe('hello')
  })

  it('ignores non-text events (system/hook/result/assistant/message_stop) and blank lines', () => {
    expect(claudeTextDelta('')).toBeNull()
    expect(claudeTextDelta('   ')).toBeNull()
    expect(claudeTextDelta(JSON.stringify({ type: 'system', subtype: 'init' }))).toBeNull()
    expect(claudeTextDelta(JSON.stringify({ type: 'result', result: 'done' }))).toBeNull()
    expect(
      claudeTextDelta(JSON.stringify({ type: 'stream_event', event: { type: 'message_stop' } })),
    ).toBeNull()
  })

  it('returns null on malformed JSON (never throws)', () => {
    expect(claudeTextDelta('{not json')).toBeNull()
  })
})

describe('claudeArgs (isolated, tool-less, no-settings invocation)', () => {
  it('builds the isolated headless arg list with our system prompt and model', () => {
    const args = claudeArgs('claude-opus-4-8', 'SYS')
    expect(args).toContain('-p')
    expect(args).toEqual(expect.arrayContaining(['--output-format', 'stream-json']))
    expect(args).toContain('--verbose')
    expect(args).toContain('--include-partial-messages')
    expect(args).toEqual(expect.arrayContaining(['--model', 'claude-opus-4-8']))
    // Isolation: no tools, no settings sources (drops user hooks), full system-prompt replace.
    expect(args).toEqual(expect.arrayContaining(['--allowedTools', '']))
    expect(args).toEqual(expect.arrayContaining(['--setting-sources', '']))
    expect(args).toEqual(expect.arrayContaining(['--system-prompt', 'SYS']))
  })
})

describe('claudeArgs tool access', () => {
  // This one is the regression gate: existing callers such as KB must not change by a single word.
  it('keeps tools disabled when no access is given', () => {
    const args = claudeArgs('m', 'sys')
    const i = args.indexOf('--allowedTools')
    expect(args[i + 1]).toBe('')
    expect(args).not.toContain('--add-dir')
  })

  it('joins allowed tools with commas', () => {
    const args = claudeArgs('m', 'sys', { allowedTools: ['Read', 'Grep', 'Glob'] })
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('Read,Grep,Glob')
  })

  it('emits one --add-dir per directory', () => {
    const args = claudeArgs('m', 'sys', { addDirs: ['/ws/1', '/ws/2'] })
    expect(args.filter((a) => a === '--add-dir')).toHaveLength(2)
    expect(args[args.indexOf('/ws/1') - 1]).toBe('--add-dir')
  })

  // Opening up the tools and opening up the setting sources are two separable things; this change
  // only opens up the former.
  it('never re-enables setting sources', () => {
    const args = claudeArgs('m', 'sys', { allowedTools: ['Read'], addDirs: ['/ws'] })
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('')
  })
})

describe('the disallowedTools of claudeArgs', () => {
  it('assembles a single comma-joined --disallowedTools when it is given', () => {
    const args = claudeArgs('m', 'sys', { disallowedTools: ['Write', 'Edit', 'Bash'] })
    const i = args.indexOf('--disallowedTools')
    expect(i).toBeGreaterThanOrEqual(0)
    expect(args[i + 1]).toBe('Write,Edit,Bash')
  })

  it('does not assemble this argument at all when it is absent — the CLI would read an empty string as an empty rule', () => {
    expect(claudeArgs('m', 'sys')).not.toContain('--disallowedTools')
    expect(claudeArgs('m', 'sys', { disallowedTools: [] })).not.toContain('--disallowedTools')
  })

  it('does not interfere with allowedTools — when both are given, both are in the argv', () => {
    const args = claudeArgs('m', 'sys', {
      allowedTools: ['Read', 'Grep'],
      disallowedTools: ['Bash'],
    })
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('Read,Grep')
    expect(args[args.indexOf('--disallowedTools') + 1]).toBe('Bash')
  })
})

// A CLI that never emits a word and never exits. The real form: once the CLI has Grep, it runs
// several rounds of its own inside the child process, and the outer layer receives not a byte.
function hangingSpawn(): {
  spawnFn: typeof import('node:child_process').spawn
  killed: () => string[]
} {
  const signals: string[] = []
  const child = new EventEmitter() as EventEmitter & Record<string, unknown>
  child.stdout = new Readable({ read() {} }) // never pushes, never ends
  child.stdin = { end: () => undefined, on: () => undefined }
  child.kill = (signal: string) => {
    signals.push(signal)
    return true
  }
  return {
    spawnFn: (() => child) as unknown as typeof import('node:child_process').spawn,
    killed: () => signals,
  }
}

// The scenario that really reaches the fork "timeout check vs. exit-code check": after the child
// process has been killed by our killTimer with SIGKILL, stdout **ends immediately**, and the close
// event then carries a non-zero exit code (that is exactly the exit code of a process really hit by
// SIGKILL). Unlike hangingSpawn — hangingSpawn's stdout never ends, so the
// `Promise.race([iterator.next(), deadline])` in the read loop is interrupted by the deadline's own
// reject **before** it reaches the exit-code check, and never gets to those two ifs. This stand-in
// deliberately gives the deadline's grace (killGraceMs) a very large value, so that the chain
// kill → stdout ends → exit resolve reliably finishes before the deadline fires, forcing the flow to
// really reach those two lines about "which of timedOut and code is checked first".
function killedThenExitsNonZeroSpawn(): {
  spawnFn: typeof import('node:child_process').spawn
} {
  const child = new EventEmitter() as EventEmitter & Record<string, unknown>
  const stdout = new Readable({ read() {} })
  child.stdout = stdout
  child.stdin = { end: () => undefined, on: () => undefined }
  child.kill = () => {
    // After a real SIGKILL the kernel reclaims the pipe: stdout ends, then the process exits with a
    // non-zero code (by convention 137 = 128+SIGKILL).
    stdout.push(null)
    queueMicrotask(() => child.emit('close', 137))
    return true
  }
  return {
    spawnFn: (() => child) as unknown as typeof import('node:child_process').spawn,
  }
}

// Captures the argv actually passed to spawn and lets the CLI wrap up normally right away (stdout
// ends, code 0) — used only to verify the pass-through chain config → claudeArgs, and it must not
// run into the timeout mechanism.
function capturingSpawn(): {
  spawnFn: typeof import('node:child_process').spawn
  argv: () => string[]
} {
  let captured: string[] = []
  const child = new EventEmitter() as EventEmitter & Record<string, unknown>
  const stdout = new Readable({ read() {} })
  child.stdout = stdout
  child.stdin = { end: () => undefined, on: () => undefined }
  child.kill = () => true
  const spawnFn = ((_bin: string, args: string[]) => {
    captured = args
    queueMicrotask(() => {
      stdout.push(null)
      child.emit('close', 0)
    })
    return child
  }) as unknown as typeof import('node:child_process').spawn
  return { spawnFn, argv: () => captured }
}

// Regression gate: the line in `createClaudeCliStreamer` that hands
// `config.allowedTools`/`disallowedTools`/`addDirs` on to `claudeArgs` is not backed by the type
// system (they are all optional fields) — drop any one of those pass-throughs and the existing pure
// function tests for `claudeArgs` are still all green, because they call `claudeArgs` directly and do
// not go through this argument-passing path at all. Only this test walks the complete path
// (`ClaudeCliConfig` → `createClaudeCliStreamer` → the argv actually spawned), and only that can
// guard the fact that "the configuration really made it into the argv".
describe('createClaudeCliStreamer passes config through to claudeArgs', () => {
  it('allowedTools/disallowedTools/addDirs all appear in the actual argv', async () => {
    const { spawnFn, argv } = capturingSpawn()
    const stream = createClaudeCliStreamer({
      bin: 'claude',
      model: 'm',
      spawnFn,
      allowedTools: ['Read', 'Grep'],
      disallowedTools: ['Bash', 'Write'],
      addDirs: ['/ws/1'],
    })
    for await (const chunk of stream({ system: 'SYS', userText: 'u' })) {
      void chunk
      // this chain does not produce any text
    }
    const args = argv()
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('Read,Grep')
    expect(args[args.indexOf('--disallowedTools') + 1]).toBe('Bash,Write')
    expect(args.filter((a) => a === '--add-dir')).toHaveLength(1)
    expect(args[args.indexOf('/ws/1') - 1]).toBe('--add-dir')
    // Cover at zero extra cost that the value of the system prompt really made it into the argv.
    expect(args[args.indexOf('--system-prompt') + 1]).toBe('SYS')
  })
})

// A CLI that exits before it read its input (an unknown flag on an older CLI, an early crash) leaves
// the write with nowhere to go, and Node reports that as an `error` on stdin. Unlistened, it is an
// uncaught exception and takes the whole backend down. Proved against a real process: the defect is
// the pipe, which a double does not have.
describe('a CLI that exits without reading its input', () => {
  it('fails the call, not the process', async () => {
    const real = jest.requireActual<typeof import('node:child_process')>('node:child_process')
    const spawnFn = ((_bin: string, _args: string[], options: object) =>
      real.spawn(
        process.execPath,
        ['-e', 'process.exit(3)'],
        options,
      )) as unknown as typeof import('node:child_process').spawn
    const stream = createClaudeCliStreamer({ bin: 'claude', model: 'm', spawnFn })
    await expect(
      (async () => {
        for await (const chunk of stream({ system: 's', userText: 'x'.repeat(3 * 1024 * 1024) })) {
          void chunk
          /* noop */
        }
      })(),
    ).rejects.toThrow(/claude CLI/)
  }, 30_000)
})

describe('the time upper bounds of createClaudeCliStreamer', () => {
  it('throws ClaudeCliTimeoutError when there is still no output after totalMs has passed', async () => {
    const { spawnFn } = hangingSpawn()
    const stream = createClaudeCliStreamer({
      bin: 'claude',
      model: 'm',
      spawnFn,
      timeouts: { totalMs: 30, killGraceMs: 5 },
    })
    await expect(
      (async () => {
        for await (const chunk of stream({ system: 's', userText: 'u' })) {
          void chunk
          // not a single byte will arrive
        }
      })(),
    ).rejects.toBeInstanceOf(ClaudeCliTimeoutError)
  })

  it('sends SIGKILL to the child process after the timeout — a hung process ignores politer signals', async () => {
    const { spawnFn, killed } = hangingSpawn()
    const stream = createClaudeCliStreamer({
      bin: 'claude',
      model: 'm',
      spawnFn,
      timeouts: { totalMs: 30, killGraceMs: 5 },
    })
    await expect(
      (async () => {
        for await (const chunk of stream({ system: 's', userText: 'u' })) {
          void chunk
          /* noop */
        }
      })(),
    ).rejects.toThrow()
    expect(killed()).toContain('SIGKILL')
  })

  it('the default budgets exist and are positive — a mutant changed to 0/a negative number would make the timeout fire immediately', () => {
    expect(DEFAULT_CLAUDE_CLI_TIMEOUTS.totalMs).toBeGreaterThan(0)
    expect(DEFAULT_CLAUDE_CLI_TIMEOUTS.killGraceMs).toBeGreaterThan(0)
  })

  it('order matters: after the timeout SIGKILL, exit resolves with a non-zero code, and what is thrown is ClaudeCliTimeoutError and not "the CLI died"', async () => {
    const { spawnFn } = killedThenExitsNonZeroSpawn()
    const stream = createClaudeCliStreamer({
      bin: 'claude',
      model: 'm',
      spawnFn,
      // killGraceMs is deliberately given a very large value: the chain kill → stdout ends → exit
      // resolves with 137 needs only a single microtask to finish, reliably earlier than the overall
      // gate of totalMs + killGraceMs, so the flow definitely goes through those two ifs for
      // "timedOut / code" instead of being interrupted first by the deadline's own reject.
      timeouts: { totalMs: 10, killGraceMs: 10_000 },
    })
    await expect(
      (async () => {
        for await (const chunk of stream({ system: 's', userText: 'u' })) {
          void chunk
          /* noop */
        }
      })(),
    ).rejects.toBeInstanceOf(ClaudeCliTimeoutError)
  })
})

// A CLI that has written the first line of its answer and is still working on the rest, which is
// where a consumer that changes its mind finds it.
function midAnswerSpawn(): {
  spawnFn: typeof import('node:child_process').spawn
  killed: () => string[]
  stdout: () => Readable
  close: () => void
} {
  const signals: string[] = []
  const child = new EventEmitter() as EventEmitter & Record<string, unknown>
  const stdout = new Readable({ read() {} })
  child.stdout = stdout
  child.stdin = { end: () => undefined, on: () => undefined }
  child.kill = (signal: string) => {
    signals.push(signal)
    return true
  }
  stdout.push(
    `${JSON.stringify({
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hello' } },
    })}\n`,
  )
  // The streamer waits for a gate slot before it spawns, so the exit is staged for the spawn.
  let exitOnSpawn = false
  return {
    spawnFn: (() => {
      if (exitOnSpawn) {
        stdout.push(null)
        queueMicrotask(() => child.emit('close', 0))
      }
      return child
    }) as unknown as typeof import('node:child_process').spawn,
    killed: () => signals,
    stdout: () => stdout,
    close: () => {
      exitOnSpawn = true
    },
  }
}

// The leak this closes (MEASURED 2026-09-18 against the live backend): a consumer that drops this
// stream mid-answer issues a `return()` on the generator, and the abandoned `claude` was still
// running long afterwards. The `finally` cleared the timers, so by then nothing was left that
// could ever have ended it. The ordinary case is an HTTP caller disconnecting while it streams.
describe('a consumer that abandons the stream mid-answer', () => {
  it('kills the child process instead of leaving it running unattended', async () => {
    const { spawnFn, killed } = midAnswerSpawn()
    const stream = createClaudeCliStreamer({ bin: 'claude', model: 'm', spawnFn })
    const iterator = stream({ system: 's', userText: 'u' })[Symbol.asyncIterator]()

    expect(await iterator.next()).toEqual({ done: false, value: 'hello' })
    await iterator.return?.(undefined)

    expect(killed()).toContain('SIGKILL')
  })

  it('destroys stdout as well, so nothing is left holding a pipe nobody reads', async () => {
    const { spawnFn, stdout } = midAnswerSpawn()
    const stream = createClaudeCliStreamer({ bin: 'claude', model: 'm', spawnFn })
    const iterator = stream({ system: 's', userText: 'u' })[Symbol.asyncIterator]()

    await iterator.next()
    await iterator.return?.(undefined)

    expect(stdout().destroyed).toBe(true)
  })

  // The other half: a call that ended by itself has no process left to signal, and signalling anyway
  // would turn every ordinary answer into a kill.
  it('signals nothing when the CLI has already exited on its own', async () => {
    const { spawnFn, killed, close } = midAnswerSpawn()
    const stream = createClaudeCliStreamer({ bin: 'claude', model: 'm', spawnFn })
    close()

    let text = ''
    for await (const delta of stream({ system: 's', userText: 'u' })) {
      text += delta
    }

    expect(text).toBe('hello')
    expect(killed()).toEqual([])
  })
})

// The idle limit, which is what a call that WRITES something needs. MEASURED three times in one
// afternoon at three different wall clock limits: a repository read at 90s, a page rewritten at 90s
// and a page rewritten again at 300s, every one streaming steadily when it was killed.
describe('the idle limit', () => {
  // A CLI that keeps talking. Each tick is one line of the stream-json the reader expects, so the
  // read loop really sees output rather than a raw string nobody parses.
  function talkingSpawn(ticks: number, everyMs: number) {
    const child = new EventEmitter() as EventEmitter & Record<string, unknown>
    const stdout = new Readable({ read() {} })
    child.stdout = stdout
    child.stdin = { end: () => undefined, on: () => undefined }
    child.kill = () => true
    let sent = 0
    const timer = setInterval(() => {
      if (sent++ >= ticks) {
        clearInterval(timer)
        stdout.push(null)
        child.emit('close', 0)
        return
      }
      stdout.push(
        `${JSON.stringify({
          type: 'stream_event',
          event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'x' } },
        })}\n`,
      )
    }, everyMs)
    timer.unref()
    return (() => child) as unknown as typeof import('node:child_process').spawn
  }

  const drain = async (stream: ReturnType<typeof createClaudeCliStreamer>): Promise<string> => {
    let out = ''
    for await (const delta of stream({ system: 's', userText: 'u' })) out += delta
    return out
  }

  it('lets a call that keeps producing output run past the wall clock budget', async () => {
    const stream = createClaudeCliStreamer({
      bin: 'claude',
      model: 'm',
      spawnFn: talkingSpawn(8, 10),
      // The wall clock ceiling is generous and the idle limit is what decides: eight ticks ten
      // milliseconds apart run well past a 40ms limit, and none of them is ever 30ms of silence.
      timeouts: { totalMs: 5_000, idleMs: 30, killGraceMs: 5 },
    })

    await expect(drain(stream)).resolves.toBe('xxxxxxxx')
  })

  it('still kills a call that goes quiet', async () => {
    const { spawnFn } = hangingSpawn()
    const stream = createClaudeCliStreamer({
      bin: 'claude',
      model: 'm',
      spawnFn,
      timeouts: { totalMs: 60_000, idleMs: 30, killGraceMs: 5 },
    })

    await expect(drain(stream)).rejects.toBeInstanceOf(ClaudeCliTimeoutError)
  })

  // The ceiling is what the idle limit gives up: a call that streams forever would never go quiet.
  it('kills a call that never stops talking at the ceiling', async () => {
    const stream = createClaudeCliStreamer({
      bin: 'claude',
      model: 'm',
      spawnFn: talkingSpawn(10_000, 5),
      timeouts: { totalMs: 60, idleMs: 30, killGraceMs: 5 },
    })

    await expect(drain(stream)).rejects.toBeInstanceOf(ClaudeCliTimeoutError)
  })
})

const quiet = { log: () => undefined, warn: () => undefined, debug: () => undefined }
const newGate = (name: string) =>
  new CallGate(name, { max: 1, reserve: 0, adaptive: false }, { logger: quiet })

describe('createClaudeCliStreamer, the cli gate', () => {
  let gate: CallGate
  beforeEach(() => {
    gate = newGate('cli')
    jest.spyOn(callGate, 'gateFor').mockReturnValue(gate)
  })
  afterEach(() => jest.restoreAllMocks())

  it('holds an interactive slot while streaming and gives it back, also on failure', async () => {
    const acquire = jest.spyOn(gate, 'acquire')
    const { spawnFn } = capturingSpawn()
    let during = -1
    const watching = ((...a: unknown[]) => {
      during = gate.inFlightCount
      return (spawnFn as (...x: unknown[]) => unknown)(...a)
    }) as unknown as typeof spawnFn
    const stream = createClaudeCliStreamer({ bin: 'claude', model: 'm', spawnFn: watching })
    for await (const chunk of stream({ system: 's', userText: 'u' })) {
      void chunk
      // no text
    }
    expect(during).toBe(1)
    expect(gate.inFlightCount).toBe(0)
    expect(acquire).toHaveBeenCalledWith('interactive')

    const failing = createClaudeCliStreamer({
      bin: 'claude',
      model: 'm',
      spawnFn: hangingSpawn().spawnFn,
      timeouts: { totalMs: 20, killGraceMs: 5 },
    })
    await expect(
      (async () => {
        for await (const chunk of failing({ system: 's', userText: 'u' })) {
          void chunk
          // nothing arrives
        }
      })(),
    ).rejects.toBeInstanceOf(ClaudeCliTimeoutError)
    expect(gate.inFlightCount).toBe(0)
  })

  it('releases the slot when the consumer walks away', async () => {
    const stdout = new Readable({ read() {} })
    const child = new EventEmitter() as EventEmitter & Record<string, unknown>
    child.stdout = stdout
    child.stdin = { end: () => undefined, on: () => undefined }
    child.kill = () => true
    const line = JSON.stringify({
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'a' } },
    })
    stdout.push(line + '\n')
    const stream = createClaudeCliStreamer({
      bin: 'claude',
      model: 'm',
      spawnFn: (() => child) as never,
    })
    const it = stream({ system: 's', userText: 'u' })[Symbol.asyncIterator]()
    await expect(it.next()).resolves.toEqual({ value: 'a', done: false })
    expect(gate.inFlightCount).toBe(1)
    await it.return?.()
    expect(gate.inFlightCount).toBe(0)
  })

  it('kills the child when the gate closes', async () => {
    const { spawnFn, killed } = hangingSpawn()
    const stream = createClaudeCliStreamer({
      bin: 'claude',
      model: 'm',
      spawnFn,
      timeouts: { totalMs: 200, killGraceMs: 5 },
    })
    const done = (async () => {
      for await (const chunk of stream({ system: 's', userText: 'u' })) {
        void chunk
        // nothing arrives
      }
    })()
    done.catch(() => undefined)
    await new Promise((r) => setTimeout(r, 20))
    await gate.close(10)
    expect(killed()).toContain('SIGKILL')
    await done.catch(() => undefined)
  })
})

// Recorded shape of UC-S6-5 case 002: the model narrates, calls a tool, narrates again, and only
// the last turn is the answer. The old streamer joined all three and the JSON no longer parsed.
function streamEvent(event: object): string {
  return JSON.stringify({ type: 'stream_event', event })
}
function turn(text: string, tool: boolean): string[] {
  return [
    streamEvent({ type: 'message_start' }),
    streamEvent({
      type: 'content_block_delta',
      delta: { type: 'text_delta', text },
    }),
    ...(tool
      ? [streamEvent({ type: 'content_block_start', content_block: { type: 'tool_use' } })]
      : []),
    streamEvent({ type: 'message_stop' }),
  ]
}
function replaySpawn(lines: string[]): typeof import('node:child_process').spawn {
  const child = new EventEmitter() as EventEmitter & Record<string, unknown>
  const stdout = new Readable({ read() {} })
  child.stdout = stdout
  child.stdin = { end: () => undefined, on: () => undefined }
  child.kill = () => true
  return (() => {
    queueMicrotask(() => {
      stdout.push(lines.join('\n') + '\n')
      stdout.push(null)
      child.emit('close', 0)
    })
    return child
  }) as unknown as typeof import('node:child_process').spawn
}

describe('createClaudeCliStreamer with tools unlocked', () => {
  const lines = [
    ...turn("I'll start by exploring the workspace.", true),
    ...turn('Let me tighten the page.\n\n', true),
    ...turn('{"outcome":"drafted"}', false),
  ]
  const collect = async (allowedTools: string[]): Promise<string> => {
    const stream = createClaudeCliStreamer({
      bin: 'claude',
      model: 'm',
      spawnFn: replaySpawn(lines),
      allowedTools,
    })
    let out = ''
    for await (const chunk of stream({ system: 'S', userText: 'u' })) out += chunk
    return out
  }

  it('returns only the last turn, not the narration of the tool turns', async () => {
    expect(await collect(['Read', 'Write'])).toBe('{"outcome":"drafted"}')
  })

  it('keeps streaming every delta for a tool-less call', async () => {
    expect(await collect([])).toContain("I'll start")
  })
})
