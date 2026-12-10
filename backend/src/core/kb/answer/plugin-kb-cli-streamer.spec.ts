import * as callGate from '../../model-http/call-gate'
import { CallGate } from '../../model-http/call-gate'
import { PassThrough } from 'node:stream'
import { EventEmitter } from 'node:events'
import {
  parsePluginKbCliLine,
  pluginKbCliArgs,
  createPluginKbCliStreamer,
} from './plugin-kb-cli-streamer'
import type { AnswerEvent } from './answer.types'

// Minimal fake child: stdout is a PassThrough we push NDJSON lines into; stdin is a sink; close() ends it.
function fakeSpawn(lines: string[], exitCode = 0) {
  const child = new EventEmitter() as EventEmitter & {
    stdout: PassThrough
    stdin: PassThrough
    kill: (sig?: string) => void
    killed: boolean
  }
  child.stdout = new PassThrough()
  child.stdin = new PassThrough()
  child.killed = false
  child.kill = () => {
    child.killed = true
    child.stdout.end()
    child.emit('close', 143)
  }
  // Scheduled when the streamer spawns (it waits for a gate slot first), not when the fake is built.
  return () => {
    queueMicrotask(() => {
      for (const l of lines) {
        child.stdout.write(l + '\n')
      }
      child.stdout.end()
      child.emit('close', exitCode)
    })
    return child as unknown as ReturnType<typeof import('node:child_process').spawn>
  }
}

async function collect(it: AsyncIterable<AnswerEvent>): Promise<AnswerEvent[]> {
  const out: AnswerEvent[] = []
  for await (const ev of it) {
    out.push(ev)
  }
  return out
}

// A fake child whose stdout/close/error we drive by hand (for abort, early-break, and late-error timing).
function controllableFake() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: PassThrough
    stdin: PassThrough
    kill: (sig?: string) => void
    killed: boolean
  }
  child.stdout = new PassThrough()
  child.stdin = new PassThrough()
  child.killed = false
  child.kill = () => {
    if (child.killed) {
      return
    }
    child.killed = true
    child.stdout.end()
    child.emit('close', 143)
  }
  return {
    factory: (() => child) as unknown as typeof import('node:child_process').spawn,
    child,
    push: (line: string) => child.stdout.write(line + '\n'),
    error: (err: Error) => child.emit('error', err),
  }
}

const tokenLine = JSON.stringify({
  type: 'stream_event',
  event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'A' } },
})

describe('parsePluginKbCliLine', () => {
  it('captures session_id from the init line and emits nothing', () => {
    const line = JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-1', tools: [] })
    expect(parsePluginKbCliLine(line)).toEqual({ events: [], sessionId: 'sid-1' })
  })

  it('maps a text_delta stream_event to a token event', () => {
    const line = JSON.stringify({
      type: 'stream_event',
      session_id: 'sid-1',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hallo' } },
    })
    expect(parsePluginKbCliLine(line)).toEqual({
      events: [{ type: 'token', text: 'Hallo' }],
      sessionId: 'sid-1',
    })
  })

  it('maps a Task tool_use (subagent) on the complete assistant line to a searching event', () => {
    const line = JSON.stringify({
      type: 'assistant',
      session_id: 'sid-1',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'ignored here' },
          {
            type: 'tool_use',
            id: 't1',
            name: 'Task',
            input: { subagent_type: 'pk:research', description: 'Abrechnung' },
          },
        ],
      },
    })
    expect(parsePluginKbCliLine(line)).toEqual({
      events: [{ type: 'searching', query: 'Abrechnung' }],
      sessionId: 'sid-1',
    })
  })

  it('maps a Read tool_use to a reading event and Grep to searching', () => {
    const read = JSON.stringify({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'r', name: 'Read', input: { file_path: '/repo/projects/a.md' } },
        ],
      },
    })
    const grep = JSON.stringify({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'g', name: 'Grep', input: { pattern: 'SEPA' } }],
      },
    })
    expect(parsePluginKbCliLine(read).events).toEqual([
      { type: 'reading', documentId: '/repo/projects/a.md' },
    ])
    expect(parsePluginKbCliLine(grep).events).toEqual([{ type: 'searching', query: 'SEPA' }])
  })

  it('maps the result line to a done event', () => {
    const line = JSON.stringify({
      type: 'result',
      subtype: 'success',
      session_id: 'sid-1',
      result: 'final',
    })
    expect(parsePluginKbCliLine(line)).toEqual({ events: [{ type: 'done' }], sessionId: 'sid-1' })
  })

  it('never throws and emits nothing for blanks, malformed JSON, and unknown lines', () => {
    expect(parsePluginKbCliLine('')).toEqual({ events: [] })
    expect(parsePluginKbCliLine('{not json')).toEqual({ events: [] })
    expect(
      parsePluginKbCliLine(
        JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result' }] } }),
      ).events,
    ).toEqual([])
    expect(parsePluginKbCliLine('null')).toEqual({ events: [] })
    expect(
      parsePluginKbCliLine(JSON.stringify({ type: 'assistant', message: { content: [null] } }))
        .events,
    ).toEqual([])
  })
})

describe('pluginKbCliArgs', () => {
  it('loads the plugin dir, emits stream-json with partial messages, and a read-only tool allowlist', () => {
    const args = pluginKbCliArgs({ pluginDir: '/repo/plugin' })
    expect(args).toContain('-p')
    expect(args).toEqual(expect.arrayContaining(['--output-format', 'stream-json']))
    expect(args).toContain('--include-partial-messages')
    expect(args).toEqual(expect.arrayContaining(['--plugin-dir', '/repo/plugin']))
    expect(args).toEqual(expect.arrayContaining(['--allowedTools', 'Read,Grep,Glob,Task']))
    // Prompt is NOT on argv (piped via stdin).
    expect(args.every((a) => !a.startsWith('Was '))).toBe(true)
    // No resume flag when no session.
    expect(args).not.toContain('--resume')
  })

  it('appends --resume <sessionId> when resuming a thread', () => {
    const args = pluginKbCliArgs({ pluginDir: '/repo/plugin', resumeSessionId: 'sid-42' })
    expect(args).toEqual(expect.arrayContaining(['--resume', 'sid-42']))
  })
})

describe('createPluginKbCliStreamer', () => {
  it('parses stream-json to events and reports the session id', async () => {
    const lines = [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-9', tools: [] }),
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 't', name: 'Task', input: { description: 'Abrechnung' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'stream_event',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Antwort' } },
      }),
      JSON.stringify({ type: 'result', subtype: 'success', result: 'Antwort' }),
    ]
    let seen = ''
    const stream = createPluginKbCliStreamer({
      bin: 'claude',
      repoPath: '/repo',
      spawnFn: fakeSpawn(lines) as never,
    })
    const events = await collect(
      stream({ question: 'Was ist Abrechnung?', onSession: (id) => (seen = id) }),
    )
    expect(seen).toBe('sid-9')
    expect(events).toEqual([
      { type: 'searching', query: 'Abrechnung' },
      { type: 'token', text: 'Antwort' },
      { type: 'done' },
    ])
  })

  it('throws when the process exits non-zero before yielding anything (so the caller can degrade)', async () => {
    const stream = createPluginKbCliStreamer({
      bin: 'claude',
      repoPath: '/repo',
      spawnFn: fakeSpawn([], 1) as never,
    })
    await expect(collect(stream({ question: 'x' }))).rejects.toThrow()
  })

  it('kills the child when the abort signal fires', async () => {
    const f = controllableFake()
    const ac = new AbortController()
    const stream = createPluginKbCliStreamer({
      bin: 'claude',
      repoPath: '/repo',
      spawnFn: f.factory as never,
    })
    const it = stream({ question: 'q', signal: ac.signal })[Symbol.asyncIterator]()
    f.push(tokenLine)
    const first = await it.next()
    expect(first.value).toEqual({ type: 'token', text: 'A' })
    ac.abort()
    const rest = await it.next()
    expect(rest.done).toBe(true)
    expect(f.child.killed).toBe(true)
  })

  it('kills the child when the consumer breaks early (no orphaned subprocess)', async () => {
    const f = controllableFake()
    const stream = createPluginKbCliStreamer({
      bin: 'claude',
      repoPath: '/repo',
      spawnFn: f.factory as never,
    })
    f.push(tokenLine)
    for await (const ev of stream({ question: 'q' })) {
      expect(ev).toEqual({ type: 'token', text: 'A' })
      break
    }
    expect(f.child.killed).toBe(true)
  })

  it('does not let an EPIPE on stdin escape as an unhandled stream error', async () => {
    const f = controllableFake()
    const stream = createPluginKbCliStreamer({
      bin: 'claude',
      repoPath: '/repo',
      spawnFn: f.factory as never,
    })
    const it = stream({ question: 'q' })[Symbol.asyncIterator]()
    f.push(tokenLine)
    expect((await it.next()).value).toEqual({ type: 'token', text: 'A' })
    // The CLI exited and closed its stdin while the prompt was being written. Without an 'error'
    // listener on the stream, emitting 'error' throws — out of this test, and out of the process in
    // production, which is outside the fail-open contract entirely.
    const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
    expect(() => f.child.stdin.emit('error', epipe)).not.toThrow()
    f.child.stdout.end()
    f.child.emit('close', 0)
    expect((await it.next()).done).toBe(true)
  })

  it('does not corrupt a multi-byte character split across two stdout chunks', async () => {
    const f = controllableFake()
    const stream = createPluginKbCliStreamer({
      bin: 'claude',
      repoPath: '/repo',
      spawnFn: f.factory as never,
    })
    const it = stream({ question: 'q' })[Symbol.asyncIterator]()
    const line =
      JSON.stringify({
        type: 'stream_event',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'ABC' } },
      }).replace('ABC', '\u7ed3\u7b97') + '\n'
    const buf = Buffer.from(line, 'utf8')
    // Cut one byte into the first three-byte character, the way a pipe read boundary does.
    const cut = buf.indexOf(Buffer.from('\u7ed3', 'utf8')) + 1
    // The consumer has to be reading already, or Readable.read() joins the two buffered chunks and
    // the boundary this test is about never reaches the decode.
    const first = it.next()
    await new Promise((r) => setImmediate(r))
    f.child.stdout.write(buf.subarray(0, cut))
    await new Promise((r) => setImmediate(r))
    f.child.stdout.write(buf.subarray(cut))
    expect((await first).value).toEqual({ type: 'token', text: '\u7ed3\u7b97' })
    f.child.stdout.end()
    f.child.emit('close', 0)
    expect((await it.next()).done).toBe(true)
  })

  it('does NOT throw when the process errors after events have flowed (never throw mid-stream)', async () => {
    const f = controllableFake()
    const stream = createPluginKbCliStreamer({
      bin: 'claude',
      repoPath: '/repo',
      spawnFn: f.factory as never,
    })
    const it = stream({ question: 'q' })[Symbol.asyncIterator]()
    f.push(tokenLine)
    const first = await it.next()
    expect(first.value).toEqual({ type: 'token', text: 'A' })
    f.error(new Error('post-spawn failure'))
    const rest = await it.next()
    expect(rest.done).toBe(true)
  })
})

const quiet = { log: () => undefined, warn: () => undefined, debug: () => undefined }
const newGate = (name: string) =>
  new CallGate(name, { max: 1, reserve: 0, adaptive: false }, { logger: quiet })

describe('createPluginKbCliStreamer, the cli gate', () => {
  let gate: CallGate
  beforeEach(() => {
    gate = newGate('cli')
    jest.spyOn(callGate, 'gateFor').mockReturnValue(gate)
  })
  afterEach(() => jest.restoreAllMocks())

  it('holds an interactive slot before the spawn and gives it back, success and failure', async () => {
    const acquire = jest.spyOn(gate, 'acquire')
    let during = -1
    const inner = fakeSpawn([JSON.stringify({ type: 'result' })])
    const spawnFn = (() => {
      during = gate.inFlightCount
      return inner()
    }) as never
    const stream = createPluginKbCliStreamer({ bin: 'claude', repoPath: '/repo', spawnFn })
    await collect(stream({ question: 'q' }))
    expect(during).toBe(1)
    expect(gate.inFlightCount).toBe(0)
    expect(acquire).toHaveBeenCalledWith('interactive', { signal: undefined })

    const failing = createPluginKbCliStreamer({
      bin: 'claude',
      repoPath: '/repo',
      spawnFn: fakeSpawn([], 1) as never,
    })
    await expect(collect(failing({ question: 'x' }))).rejects.toThrow()
    expect(gate.inFlightCount).toBe(0)
  })

  it('kills the child when the gate closes', async () => {
    const f = controllableFake()
    const stream = createPluginKbCliStreamer({
      bin: 'claude',
      repoPath: '/repo',
      spawnFn: f.factory as never,
    })
    const pending = collect(stream({ question: 'q' }))
    pending.catch(() => undefined)
    await new Promise((r) => setTimeout(r, 20))
    expect(gate.inFlightCount).toBe(1)
    await gate.close(10)
    expect(f.child.killed).toBe(true)
    await expect(pending).rejects.toThrow(/exited with code 143/)
    expect(gate.inFlightCount).toBe(0)
  })

  it('spawns nothing when the caller aborts while queued', async () => {
    const held = await gate.acquire('interactive')
    const spawnFn = jest.fn()
    const ac = new AbortController()
    const stream = createPluginKbCliStreamer({
      bin: 'claude',
      repoPath: '/repo',
      spawnFn: spawnFn as never,
    })
    const pending = collect(stream({ question: 'q', signal: ac.signal }))
    pending.catch(() => undefined)
    await new Promise((r) => setTimeout(r, 10))
    ac.abort()
    await expect(pending).rejects.toThrow()
    held.release({ ok: true })
    await new Promise((r) => setTimeout(r, 10))
    expect(spawnFn).not.toHaveBeenCalled()
    expect(gate.inFlightCount).toBe(0)
  })

  it('keeps the slot until the child has exited, then SIGKILLs one that ignores SIGTERM', async () => {
    jest.useFakeTimers()
    try {
      const f = controllableFake()
      const kills: string[] = []
      f.child.kill = (sig?: string) => {
        kills.push(String(sig))
        if (sig === 'SIGKILL') {
          f.child.stdout.end()
          f.child.emit('close', 137)
        }
      }
      const stream = createPluginKbCliStreamer({
        bin: 'claude',
        repoPath: '/repo',
        spawnFn: f.factory as never,
      })
      const it = stream({ question: 'q' })[Symbol.asyncIterator]()
      const first = it.next()
      await jest.advanceTimersByTimeAsync(1)
      f.push(tokenLine)
      await first
      const ret = it.return!()
      await jest.advanceTimersByTimeAsync(1000)
      expect(kills).toEqual(['SIGTERM'])
      expect(gate.inFlightCount).toBe(1)
      await jest.advanceTimersByTimeAsync(5000)
      await ret
      expect(kills).toEqual(['SIGTERM', 'SIGKILL'])
      expect(gate.inFlightCount).toBe(0)
    } finally {
      jest.useRealTimers()
    }
  })
})
